import { setTimeout as sleep } from 'node:timers/promises';
import { fetch } from 'undici';
import { log } from './logger.js';
import { isStopping, requestStop, stopSignal } from './stop.js';
import { baseHost } from './urls.js';

/**
 * Notices that the machine's internet connection is gone, so the run stops instead of storing every remaining
 * site as "unreachable". Every request reports here: any answer from any server proves the network works; a
 * failure that looks like an outage (DNS, timeout, reset, network unreachable) is counted. When many fail on
 * several servers and nothing has answered for a while, a connectivity probe asks well-known endpoints. If they
 * don't answer twice either, the outage is confirmed and the run stops like Ctrl+C: running sites are not stored,
 * the list stays interrupted and the same command resumes it later.
 *
 * SCRAPER_NETWORK_CHECK=0 turns it off; SCRAPER_PROBE_URLS (comma-separated) replaces the probe endpoints.
 */

const PROBE_URLS = [
  'https://connectivitycheck.gstatic.com/generate_204',
  'https://www.cloudflare.com/cdn-cgi/trace',
  'http://detectportal.firefox.com/success.txt',
];
const PROBE_TIMEOUT_MS = 5_000;

export interface Timing {
  suspectFails: number; // outage-looking failures since the last answer that make the network suspect…
  suspectHosts: number; // …when they hit this many different servers…
  quietMs: number; // …and nothing has answered for this long
  gateFails: number; // lower bar for holding back a finished site's result (see ensureOnline)
  gateHosts: number;
  settleMs: number; // how long ensureOnline waits for some other server to answer before probing
  retryMs: number; // pause before the probe's second round
}
const DEFAULT_TIMING: Timing = { suspectFails: 8, suspectHosts: 3, quietMs: 20_000, gateFails: 3, gateHosts: 2, settleMs: 10_000, retryMs: 15_000 };
let timing = DEFAULT_TIMING;

/** Kinds (http.ts FailKind) that say "the network is down" rather than "this server is odd" (refused, TLS, private, redirects). */
const OUTAGE_KINDS = new Set(['dns', 'timeout', 'reset', 'network']);

let lastOkAt = Date.now();
let failsSinceOk = 0;
let hostsSinceOk = new Set<string>();
let probing: Promise<boolean> | null = null;
let outageSince: number | null = null;

const enabled = () => process.env.SCRAPER_NETWORK_CHECK !== '0';

/** A server answered (any HTTP status): the network works. */
export function noteOk(): void {
  lastOkAt = Date.now();
  failsSinceOk = 0;
  hostsSinceOk = new Set();
}

/** A request got no answer. Only outage-looking kinds count. */
export function noteFail(kind: string, hostname: string): void {
  if (!enabled() || !OUTAGE_KINDS.has(kind) || isStopping()) return;
  if (!failsSinceOk) hostsSinceOk = new Set();
  failsSinceOk++;
  hostsSinceOk.add(baseHost(hostname));
  if (suspect() && !probing) void checkOnline();
}

function suspect(): boolean {
  return failsSinceOk >= timing.suspectFails && hostsSinceOk.size >= timing.suspectHosts && Date.now() - lastOkAt >= timing.quietMs;
}

/** Chromium's net:: error text as a failure kind, or null for errors that aren't about the connection. */
export function browserFailKind(message: string): string | null {
  if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_ACCESS_DENIED/.test(message)) return 'network';
  if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(message)) return 'dns';
  if (/ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|Timeout .* exceeded/.test(message)) return 'timeout';
  if (/ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED/.test(message)) return 'reset';
  return null;
}

async function defaultProbe(): Promise<boolean> {
  const custom = (process.env.SCRAPER_PROBE_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const urls = custom.length ? custom : PROBE_URLS;
  const attempts = urls.map(async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'manual' });
    await res.body?.cancel().catch(() => {}); // any answer proves the connection; release the body
  });
  return Promise.any(attempts).then(() => true, () => false);
}
let probe: () => Promise<boolean> = defaultProbe;

/**
 * Whether the internet is reachable: asks the probe endpoints, once more after a pause if none answers. A second
 * miss confirms the outage and stops the run. One probe at a time; everyone shares its answer.
 */
export function checkOnline(): Promise<boolean> {
  if (probing) return probing;
  const run = (async () => {
    for (let round = 0; round < 2; round++) {
      if (isStopping()) return true; // already stopping (Ctrl+C or an outage); nothing more to decide
      if (await probe()) {
        log.info('network check: the connection works');
        noteOk();
        return true;
      }
      if (round === 0) await sleep(timing.retryMs, undefined, { signal: stopSignal() }).catch(() => {});
    }
    if (isStopping()) return true;
    outageSince = lastOkAt;
    const since = new Date(lastOkAt).toTimeString().slice(0, 8);
    log.error(`Network is down: no server has answered since ${since} and the connectivity check failed twice. Stopping the run; sites in progress are not stored`);
    requestStop('network');
    return false;
  })();
  probing = run;
  const clear = () => { if (probing === run) probing = null; };
  run.then(clear, clear);
  return run;
}

/** Whether a finished site's result looks like the outage itself: it failed with no emails, for a reason that is about the connection. */
export function looksOffline(r: { emails: unknown[]; error?: string; errorDetail?: string }): boolean {
  return !r.emails.length && r.error === 'unreachable' && OUTAGE_KINDS.has(r.errorDetail ?? '');
}

/**
 * The gate before a finished site is stored: its failed requests may have been the outage itself. Passes at once
 * unless failures piled up and no server has answered since the site started. With failures on several servers it
 * then waits briefly for any answer and probes if none comes; with one server only, it probes when the site itself
 * `looksDown` (looksOffline). False means the outage is confirmed (the run is stopping) and the site must not be stored.
 */
export async function ensureOnline(since: number, looksDown = false): Promise<boolean> {
  if (!enabled()) return true;
  if (!(failsSinceOk >= timing.gateFails && lastOkAt <= since)) return !outageConfirmed();
  if (hostsSinceOk.size >= timing.gateHosts) {
    const until = Date.now() + timing.settleMs;
    while (lastOkAt <= since && !isStopping() && Date.now() < until) await sleep(100).catch(() => {});
    if (lastOkAt > since) return !outageConfirmed();
  } else if (!looksDown) {
    return !outageConfirmed();
  }
  return (await checkOnline()) && !outageConfirmed();
}

const outageConfirmed = () => outageSince !== null && isStopping();

/** When the last server answered before the outage was confirmed (for the closing message). */
export function lastAnswerAt(): number {
  return outageSince ?? lastOkAt;
}

/** Tests only. */
export function setProbe(p: (() => Promise<boolean>) | null): void {
  probe = p ?? defaultProbe;
}
export function setNetwatchTiming(t: Partial<Timing> | null): void {
  timing = t ? { ...DEFAULT_TIMING, ...t } : DEFAULT_TIMING;
}
export function resetNetwatch(): void {
  lastOkAt = Date.now();
  failsSinceOk = 0;
  hostsSinceOk = new Set();
  probing = null;
  outageSince = null;
}
