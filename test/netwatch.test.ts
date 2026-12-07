import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { browserFailKind, checkOnline, ensureOnline, looksOffline, noteFail, noteOk, outageReason, resetNetwatch, setLoopLag, setNetwatchTiming, setProbe, type ProbeResult } from '../src/netwatch.js';
import { isStopping, resetStop, stopReason } from '../src/stop.js';

let probes = 0;
const probeWith = (answers: (boolean | ProbeResult)[]) => setProbe(async () => answers[Math.min(probes++, answers.length - 1)]);
const failOn = (hosts: number, each = 1, kind = 'dns') => {
  for (let h = 0; h < hosts; h++) for (let i = 0; i < each; i++) noteFail(kind, `h${h}.example.com`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  resetNetwatch();
  resetStop();
  probes = 0;
  setNetwatchTiming({ quietMs: 0, retryMs: 10, settleMs: 80, stallMs: 1_000, verifyMs: 0 });
  setLoopLag(() => 0);
});
afterEach(() => {
  setProbe(null);
  setLoopLag(null);
  setNetwatchTiming(null);
  resetNetwatch();
  resetStop();
});

test('a few failures, or failures on only two servers, are not suspicious', async () => {
  probeWith([false]);
  failOn(7); // 7 failures on 7 servers: one short
  noteOk();
  failOn(2, 20); // 40 on two servers: not enough different servers
  await sleep(30);
  assert.equal(probes, 0);
  assert.equal(isStopping(), false);
});

test('failures that mean the other side answered (refused, TLS, private) never count', async () => {
  probeWith([false]);
  for (const kind of ['refused', 'tls', 'private', 'redirects']) failOn(5, 5, kind);
  await sleep(30);
  assert.equal(probes, 0);
  assert.equal(isStopping(), false);
});

test('many failures on several servers start a probe; if the internet answers the run goes on and the count restarts', async () => {
  probeWith([true]);
  failOn(4, 2);
  assert.equal(await checkOnline(), true);
  assert.equal(probes, 1, 'concurrent callers share one probe');
  assert.equal(isStopping(), false);
  failOn(2, 1); // the count restarted: two failures are nothing
  await sleep(20);
  assert.equal(probes, 1);
});

test('an answer from any server resets the failures', async () => {
  probeWith([false]);
  failOn(7);
  noteOk();
  failOn(7);
  await sleep(30);
  assert.equal(probes, 0, 'never reached 8 since the last answer');
});

test('three probe rounds with no answer confirm the outage and stop the run', async () => {
  probeWith([false]);
  failOn(4, 2);
  assert.equal(await checkOnline(), false);
  assert.equal(probes, 3);
  assert.equal(isStopping(), true);
  assert.equal(stopReason(), 'network');
  assert.equal(await ensureOnline(Date.now() + 1_000), false, 'results stay unstored once the outage is confirmed');
});

test('the probe answering in the second round is not an outage', async () => {
  probeWith([false, true]);
  failOn(4, 2);
  assert.equal(await checkOnline(), true);
  assert.equal(probes, 2);
  assert.equal(isStopping(), false);
});

test('the probe answering in the third round is still not an outage', async () => {
  probeWith([false, false, true]);
  failOn(4, 2);
  assert.equal(await checkOnline(), true);
  assert.equal(probes, 3);
  assert.equal(isStopping(), false);
});

test('a crawl request answered while the check runs proves the network works, whatever the probe says', async () => {
  setProbe(async () => { await sleep(20); return false; }); // a slow probe that fails, e.g. its DNS queued behind the crawl's
  failOn(4, 2);
  setTimeout(noteOk, 5); // a crawl request gets its answer meanwhile
  assert.equal(await checkOnline(), true);
  assert.equal(isStopping(), false);
});

test('a round during which the event loop stalled is inconclusive, not an outage', async () => {
  probeWith([false]);
  setLoopLag(() => 5_000);
  failOn(4, 2);
  assert.equal(await checkOnline(), true, 'three inconclusive rounds: carry on instead of guessing');
  assert.equal(probes, 3);
  assert.equal(isStopping(), false);
  failOn(2, 1); // the count restarted: nothing suspicious
  await sleep(20);
  assert.equal(probes, 3);
});

test('a stall in only some rounds delays the verdict: real failures still confirm the outage', async () => {
  probeWith([false]);
  const lags = [5_000, 0, 0, 0];
  setLoopLag(() => lags.shift() ?? 0);
  failOn(4, 2);
  assert.equal(await checkOnline(), false);
  assert.equal(probes, 4, 'one inconclusive round plus three conclusive failures');
  assert.equal(stopReason(), 'network');
});

test('the outage message says whether the connection or DNS is down', async () => {
  probeWith([{ ok: false, reason: 'dns', errors: { dns: 'ESERVFAIL' } }]);
  failOn(4, 2);
  assert.equal(await checkOnline(), false);
  assert.match(outageReason(), /DNS is not answering/);
  resetNetwatch();
  resetStop();
  probes = 0;
  probeWith([{ ok: false, reason: 'connection' }]);
  failOn(4, 2);
  assert.equal(await checkOnline(), false);
  assert.match(outageReason(), /no probe endpoint answered/);
});

test('ensureOnline lets a site through when nothing failed, or another server answered while it waited', async () => {
  probeWith([false]);
  const since = Date.now();
  assert.equal(await ensureOnline(since), true, 'no failures');
  await sleep(5);
  failOn(2, 2); // 4 failures on 2 servers, no answer since the site started
  setTimeout(noteOk, 20);
  assert.equal(await ensureOnline(since), true);
  assert.equal(probes, 0, 'an answer made the probe unnecessary');
  assert.equal(isStopping(), false);
});

test('ensureOnline probes when failures on several servers stay unanswered, and holds the site back in an outage', async () => {
  probeWith([false]);
  const since = Date.now();
  await sleep(5);
  failOn(2, 2);
  assert.equal(await ensureOnline(since), false);
  assert.equal(stopReason(), 'network');
});

test('a lone dead site is probed only when it looks like the outage itself, and passes when the internet answers', async () => {
  probeWith([true]);
  const since = Date.now();
  await sleep(5);
  failOn(1, 4); // one server only
  assert.equal(await ensureOnline(since, false), true);
  assert.equal(probes, 0, 'an ordinary dead site is not worth a probe');
  assert.equal(await ensureOnline(since, true), true);
  assert.equal(probes, 1);
  assert.equal(isStopping(), false);
});

test('after a check found the network working, finished sites do not repeat the probe for a while', async () => {
  setNetwatchTiming({ quietMs: 0, retryMs: 10, settleMs: 80, stallMs: 1_000, verifyMs: 200 });
  probeWith([true]);
  const first = Date.now();
  await sleep(5);
  failOn(1, 4);
  assert.equal(await ensureOnline(first, true), true);
  assert.equal(probes, 1);
  await sleep(5);
  const since = Date.now();
  await sleep(5);
  failOn(1, 4); // the next dead domain, no server answered since it started
  assert.equal(await ensureOnline(since, true), true);
  assert.equal(probes, 1, 'the passed check is still fresh');
  await sleep(220);
  const third = Date.now();
  await sleep(5);
  failOn(1, 4);
  assert.equal(await ensureOnline(third, true), true);
  assert.equal(probes, 2, 'probed again once the cooldown ended');
});

test('SCRAPER_NETWORK_CHECK=0 turns it off', async () => {
  process.env.SCRAPER_NETWORK_CHECK = '0';
  try {
    probeWith([false]);
    failOn(10, 3);
    await sleep(30);
    assert.equal(probes, 0);
    assert.equal(await ensureOnline(0, true), true);
  } finally {
    delete process.env.SCRAPER_NETWORK_CHECK;
  }
});

test('Chromium connection errors map to failure kinds; page errors do not count', () => {
  assert.equal(browserFailKind('page.goto: net::ERR_INTERNET_DISCONNECTED at https://x.nz/'), 'network');
  assert.equal(browserFailKind('page.goto: net::ERR_NAME_NOT_RESOLVED at https://x.nz/'), 'dns');
  assert.equal(browserFailKind('page.goto: net::ERR_CONNECTION_TIMED_OUT at https://x.nz/'), 'timeout');
  assert.equal(browserFailKind('page.goto: Timeout 25000ms exceeded.'), 'timeout');
  assert.equal(browserFailKind('page.goto: net::ERR_CONNECTION_RESET at https://x.nz/'), 'reset');
  assert.equal(browserFailKind('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://x.nz/'), null);
  assert.equal(browserFailKind('Target page, context or browser has been closed'), null);
});

test('looksOffline: only a site that failed with no emails for a connection reason', () => {
  assert.equal(looksOffline({ emails: [], error: 'unreachable', errorDetail: 'dns' }), true);
  assert.equal(looksOffline({ emails: [], error: 'unreachable', errorDetail: 'timeout' }), true);
  assert.equal(looksOffline({ emails: [], error: 'unreachable', errorDetail: 'refused' }), false);
  assert.equal(looksOffline({ emails: [], error: 'unreachable', errorDetail: 'http-403' }), false);
  assert.equal(looksOffline({ emails: [{}], error: 'unreachable', errorDetail: 'dns' }), false);
  assert.equal(looksOffline({ emails: [] }), false);
});
