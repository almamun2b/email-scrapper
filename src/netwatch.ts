import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { Agent, fetch } from 'undici';
import { log } from './logger.js';
import { resolveFresh } from './netguard.js';
import { isStopping, requestStop, stopSignal } from './stop.js';
import { baseHost } from './urls.js';

/**
 * Notices that the machine's internet connection is gone, so the run stops instead of storing every remaining
 * site as "unreachable". Every request reports here: any answer from any server proves the network works; a
 * failure that looks like an outage (DNS, timeout, reset, network unreachable) is counted. When many fail on
 * several servers and nothing has answered for a while, a connectivity probe asks well-known endpoints. The failure
 * counts only start the check; the check decides, and it can't be fooled by the crawl's own load:
 *  - it resolves names through the same c-ares resolver as the crawl (netguard.ts), never the libuv thread pool a
 *    crowd of slow dead-domain lookups can fill, and it has IP-literal endpoints that need no DNS at all, so "the
 *    internet is down" and "DNS is not answering" are told apart;
 *  - a server answering a crawl request while the check runs proves the network works;
 *  - a round during which this process's event loop stalled is inconclusive (its timeouts mean nothing);
 *  - three conclusive failed rounds, 15 s and 30 s apart, confirm the outage. The run then stops like Ctrl+C:
 *    running sites are not stored, the list stays interrupted and the same command resumes it later.
 * Every failed round is logged with each endpoint's error, so a false alarm can be diagnosed from the log.
 *
 * SCRAPER_NETWORK_CHECK=0 turns it off; SCRAPER_PROBE_URLS (comma-separated) replaces the probe endpoints.
 */

const PROBE_URLS = [
  'https://connectivitycheck.gstatic.com/generate_204',
  'https://www.cloudflare.com/cdn-cgi/trace',
  'http://detectportal.firefox.com/success.txt',
];
/** Reached by address: answering proves the connection works without needing DNS (any HTTP status counts). */
const PROBE_IP_URLS = ['https://1.1.1.1/cdn-cgi/trace', 'https://8.8.8.8/'];
/** Names tried (uncached) when only the IP endpoints answered: if none resolves, DNS is what is down. */
const PROBE_NAMES = ['www.cloudflare.com', 'www.google.com'];
const PROBE_TIMEOUT_MS = 8_000;
const MAX_ROUNDS = 3; // conclusive failed rounds that confirm an outage
const MAX_INCONCLUSIVE = 3; // rounds lost to a stalled event loop before giving up on judging

export interface Timing {
  suspectFails: number; // outage-looking failures since the last answer that make the network suspect…
  suspectHosts: number; // …when they hit this many different servers…
  quietMs: number; // …and nothing has answered for this long
  gateFails: number; // lower bar for holding back a finished site's result (see ensureOnline)
  gateHosts: number;
  settleMs: number; // how long ensureOnline waits for some other server to answer before probing
  retryMs: number; // pause before the probe's second round (the third waits twice as long)
  stallMs: number; // an event-loop stall this long inside a probe round makes the round inconclusive
  verifyMs: number; // after a check found the network working, finished sites skip the gate's probe for this long
}
const DEFAULT_TIMING: Timing = { suspectFails: 8, suspectHosts: 3, quietMs: 20_000, gateFails: 3, gateHosts: 2, settleMs: 10_000, retryMs: 15_000, stallMs: PROBE_TIMEOUT_MS / 2, verifyMs: 60_000 };
let timing = DEFAULT_TIMING;

/** Kinds (http.ts FailKind) that say "the network is down" rather than "this server is odd" (refused, TLS, private, redirects). */
const OUTAGE_KINDS = new Set(['dns', 'timeout', 'reset', 'network']);

let lastOkAt = Date.now();
let failsSinceOk = 0;
let hostsSinceOk = new Set<string>();
let probing: Promise<boolean> | null = null;
let outageSince: number | null = null;
let outageDetail = '';
let verifiedAt = 0; // when a check last found the network working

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

/** What a probe round found: whether the internet works, and when not, why plus each endpoint's error. */
export interface ProbeResult {
  ok: boolean;
  reason?: 'connection' | 'dns';
  errors?: Record<string, string>;
}

/** The probe's own lookups: c-ares through netguard, uncached, so a DNS outage shows and the thread pool isn't needed. */
function freshLookup(hostname: string, options: LookupOptions, cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void): void {
  resolveFresh(hostname.toLowerCase()).then(
    (addrs) => {
      const list = options.family === 4 || options.family === 6 ? addrs.filter((a) => a.family === options.family) : addrs;
      if (!list.length) return cb(Object.assign(new Error(`no address for ${hostname}`), { code: 'ENOTFOUND' }), '');
      if (options.all) cb(null, list);
      else cb(null, list[0].address, list[0].family);
    },
    (err) => cb(err, ''),
  );
}

const errText = (err: unknown): string => String((err as { cause?: { code?: string } })?.cause?.code ?? (err as Error)?.name ?? err);

async function defaultProbe(): Promise<ProbeResult> {
  const custom = (process.env.SCRAPER_PROBE_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const named = custom.length ? custom : PROBE_URLS;
  const byIp = custom.length ? [] : PROBE_IP_URLS;
  // an Agent of its own: the crawl's connection pool and per-server slots can't delay or block the check
  const agent = new Agent({ connect: { lookup: freshLookup, timeout: PROBE_TIMEOUT_MS } });
  const errors: Record<string, string> = {};
  const attempt = (url: string) => (async () => {
    try {
      const res = await fetch(url, { dispatcher: agent, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'manual' });
      await res.body?.cancel().catch(() => {}); // any answer proves the connection; release the body
    } catch (err) {
      errors[url] = errText(err);
      throw err;
    }
  })();
  try {
    const ip = Promise.any(byIp.map(attempt)).then(() => true, () => false);
    if (await Promise.any(named.map(attempt)).then(() => true, () => false)) return { ok: true };
    if (!(await ip)) return { ok: false, reason: 'connection', errors };
    // the address endpoints answered but no name did: the connection works, DNS may not
    const resolved = await Promise.any(PROBE_NAMES.map((n) => resolveFresh(n))).then(() => true, (err: AggregateError) => { errors.dns = errText(err.errors?.[0]); return false; });
    return resolved ? { ok: true } : { ok: false, reason: 'dns', errors };
  } finally {
    void agent.close().catch(() => {});
  }
}
let probe: () => Promise<boolean | ProbeResult> = defaultProbe;

/** How long this process's event loop stalled during a round: a stall makes the probe's own timeouts meaningless. */
const histogram = monitorEventLoopDelay({ resolution: 20 });
let lagOverride: (() => number) | null = null;
const lagStart = () => { if (!lagOverride) { histogram.reset(); histogram.enable(); } };
const lagMs = () => (lagOverride ? lagOverride() : histogram.max / 1e6);
const lagStop = () => { if (!lagOverride) histogram.disable(); };

/**
 * Whether the internet is reachable: runs probe rounds (15 s then 30 s apart). A round that passes, or any crawl
 * request answered meanwhile, ends the check with "online". A round during which the event loop stalled is
 * inconclusive. Three conclusive failures confirm the outage and stop the run. One check at a time; everyone
 * shares its answer.
 */
export function checkOnline(): Promise<boolean> {
  if (probing) return probing;
  const checkStart = Date.now();
  const run = (async () => {
    let failed = 0;
    let inconclusive = 0;
    let last: ProbeResult = { ok: false, reason: 'connection' };
    lagStart();
    try {
      for (let round = 0; failed < MAX_ROUNDS; round++) {
        if (isStopping()) return true; // already stopping (Ctrl+C or an outage); nothing more to decide
        const answered = () => lastOkAt > checkStart; // a crawl request got an answer while we asked
        const res = await probe();
        last = typeof res === 'boolean' ? { ok: res } : res;
        if (answered() || last.ok) {
          log.info(last.ok ? 'network check: the connection works' : 'network check: a server answered while the check ran, the connection works');
          noteOk();
          verifiedAt = Date.now();
          return true;
        }
        const lag = Math.round(lagMs());
        const evidence = { round: round + 1, reason: last.reason, errors: last.errors, eventLoopStallMs: lag, failsSinceOk, hosts: hostsSinceOk.size };
        if (lag >= timing.stallMs) {
          log.warn(evidence, 'network check: inconclusive (this process was too busy to judge the probe); not counted as an outage');
          if (++inconclusive >= MAX_INCONCLUSIVE) {
            log.warn({ inconclusive }, 'network check: never got a clear answer because the process kept stalling; carrying on');
            failsSinceOk = 0;
            hostsSinceOk = new Set();
            return true;
          }
        } else {
          failed++;
          log.warn(evidence, `network check: no answer (${failed} of ${MAX_ROUNDS})`);
        }
        if (failed < MAX_ROUNDS) {
          await sleep(timing.retryMs * 2 ** Math.min(round, 1), undefined, { signal: stopSignal() }).catch(() => {});
          if (answered()) { log.info('network check: a server answered while the check waited, the connection works'); noteOk(); verifiedAt = Date.now(); return true; }
          lagStart(); // a fresh round: forget the stall of the last one
        }
      }
    } finally {
      lagStop();
    }
    if (isStopping()) return true;
    outageSince = lastOkAt;
    outageDetail = last.reason === 'dns'
      ? 'the connection works but DNS is not answering (no host name resolves)'
      : 'no probe endpoint answered either by name or by address';
    const since = new Date(lastOkAt).toTimeString().slice(0, 8);
    log.error({ errors: last.errors }, `Network is down: no server has answered since ${since} and the connectivity check failed ${MAX_ROUNDS} times (${outageDetail}). Stopping the run; sites in progress are not stored`);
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
 * unless failures piled up and no server has answered since the site started (and no check found the network
 * working in the last `verifyMs`). With failures on several servers it
 * then waits briefly for any answer and probes if none comes; with one server only, it probes when the site itself
 * `looksDown` (looksOffline). False means the outage is confirmed (the run is stopping) and the site must not be stored.
 */
export async function ensureOnline(since: number, looksDown = false): Promise<boolean> {
  if (!enabled()) return true;
  if (!(failsSinceOk >= timing.gateFails && lastOkAt <= since)) return !outageConfirmed();
  // a check passed a moment ago: dead domains finishing one after another would each repeat the same probe
  if (Date.now() - verifiedAt < timing.verifyMs) return !outageConfirmed();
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

/** What the confirmed outage looked like ("no probe endpoint answered…" or "DNS is not answering"), for the closing message. */
export function outageReason(): string {
  return outageDetail;
}

/** Tests only. */
export function setProbe(p: (() => Promise<boolean | ProbeResult>) | null): void {
  probe = p ?? defaultProbe;
}
export function setNetwatchTiming(t: Partial<Timing> | null): void {
  timing = t ? { ...DEFAULT_TIMING, ...t } : DEFAULT_TIMING;
}
/** Tests only: the event-loop stall (ms) a round reports instead of the real measurement. */
export function setLoopLag(fn: (() => number) | null): void {
  lagOverride = fn;
}
export function resetNetwatch(): void {
  lastOkAt = Date.now();
  failsSinceOk = 0;
  hostsSinceOk = new Set();
  probing = null;
  outageSince = null;
  outageDetail = '';
  verifiedAt = 0;
}
