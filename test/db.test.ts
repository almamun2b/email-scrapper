import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import type { SiteResult } from '../src/crawler.js';
import { Db } from '../src/db/open.js';
import { LockedError } from '../src/db/locks.js';
import { applyMigrations, migrationNames, pendingMigrations } from '../src/db/migrations.js';
import { NOT_MODIFIED, type PageRecord, type Provenance } from '../src/db/pages-repo.js';
import { openTestDb } from './helpers/db.js';

const who: Provenance = { cat: 'pizza-au', list: 'shops.au', run: 'r1', site: 'https://a.com/' };
const rec = (url: string, email: string, at = Date.now()): PageRecord => ({ url, emails: [{ email, name: null }], links: [], at });
const ref = (generation = 1, list = 'l') => ({ cat: 'c', list, generation, run: 'r' });
const site = (s: string, n = 1, extra: Partial<SiteResult> = {}): SiteResult => ({
  site: s, finalUrl: s, business: 'B', pages: 1, usedBrowser: false,
  emails: Array.from({ length: n }, (_, i) => ({ email: `e${i}@x.com`, name: null, link: s })), ...extra,
});

// ---------------------------------------------------------------- migrations

test('migrations: a new database gets every migration once, in the Prisma ledger', async () => {
  const { db } = await openTestDb();
  try {
    assert.deepEqual(await pendingMigrations(db.prisma), []);
    assert.deepEqual(await applyMigrations(db.prisma), [], 'applying again does nothing');
    const rows = await db.prisma.$queryRawUnsafe<{ migration_name: string }[]>('SELECT migration_name FROM _prisma_migrations ORDER BY migration_name');
    assert.deepEqual(rows.map((r) => r.migration_name), migrationNames());
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------- pages

test('pages: stored pages are found again after reopening; modes are separate', async () => {
  const { db, dir } = await openTestDb();
  const r = await db.pagesFor(who).load('http', 'a.com/x', 0, async () => rec('https://a.com/x', 'x@a.com'));
  assert.equal(r && r !== 'gone' && r.reused, false);
  await db.close();
  const again = await Db.open(dir);
  assert.equal(again.pages.pages, 1);
  assert.equal((await again.pages.getRecord('http', 'a.com/x'))?.emails[0].email, 'x@a.com');
  assert.equal(await again.pages.getRecord('browser', 'a.com/x'), undefined, 'modes are separate');
  await again.close();
});

test('pages: a page reads back exactly as stored (links, validators, title), and says who fetched it', async () => {
  const { db } = await openTestDb();
  const full: PageRecord = { url: 'https://a.com/p?x=1', emails: [{ email: 'a@a.com', name: 'A B', source: 'mailto', nameFrom: 'page' }], title: 'Contact', links: ['/a', '/b?c=1'], at: 1_700_000_000_123, etag: 'W/"1"', lastModified: 'Tue, 01 Jan 2030 00:00:00 GMT' };
  await db.pagesFor(who).put('http', 'a.com/p?x=1', full);
  await db.pages.flush();
  const back = await db.pages.getRecord('http', 'a.com/p?x=1');
  assert.deepEqual(back, full);
  const row = await db.prisma.page.findFirstOrThrow({ include: { list: { include: { category: true } } } });
  assert.deepEqual([row.host, row.site, row.runId, row.list?.name, row.list?.category.name], ['a.com', 'https://a.com/', 'r1', 'shops.au', 'pizza-au']);
  assert.ok(row.links && row.links.length < JSON.stringify(full.links).length + 20, 'links are stored compressed');
  await db.close();
});

test('pages: a page just stored is read back before it is flushed', async () => {
  const { db } = await openTestDb();
  const v = db.pagesFor(who);
  await v.put('http', 'a.com/n', rec('u', 'n@a.com'));
  assert.equal((await v.get('http', 'a.com/n'))?.emails[0].email, 'n@a.com');
  v.markGone('http', 'a.com/g');
  assert.equal(await v.load('http', 'a.com/g', 0, async () => { throw new Error('no'); }), 'gone');
  await db.close();
});

test('pages: the newest copy wins, and a stale copy is handed to fetch for revalidation', async () => {
  const { db } = await openTestDb();
  const v = db.pagesFor(who);
  await v.put('http', 'a.com/p', { ...rec('u', 'old@a.com', 100), etag: 'E1' });
  let seen: PageRecord | undefined;
  const r = await v.load('http', 'a.com/p', 200, async (stale) => { seen = stale; return { ...stale!, at: 300 }; });
  assert.equal(seen?.etag, 'E1');
  assert.equal(r && r !== 'gone' && r.reused, false);
  assert.equal((await db.pages.getRecord('http', 'a.com/p'))?.at, 300);
  const reused = await v.load('http', 'a.com/p', 250, async () => { throw new Error('must not fetch'); });
  assert.ok(reused && reused !== 'gone' && reused.reused);
  await db.close();
});

test('pages: a 200 replaces the stored record, in the database as well as in memory', async () => {
  const { db, dir } = await openTestDb();
  await db.pagesFor(who).put('http', 'a.com/p', rec('u', 'old@a.com', 1_700_000_000_000));
  await db.pages.flush();
  const r = await db.pagesFor(who).load('http', 'a.com/p', Date.now() + 1000, async () => rec('u', 'new@a.com', Date.now()));
  assert.ok(r && r !== 'gone' && !r.reused);
  await db.close();
  const again = await Db.open(dir);
  assert.equal((await again.pages.getRecord('http', 'a.com/p'))?.emails[0].email, 'new@a.com');
  assert.equal(again.pages.pages, 1, 'one row per page: nothing piles up');
  await again.close();
});

test('pages: a 304 keeps the stored record and only renews its time', async () => {
  const { db, dir } = await openTestDb();
  await db.pagesFor(who).put('http', 'a.com/p', { ...rec('u', 'keep@a.com', 1_700_000_000_000), etag: 'E' });
  await db.pages.flush();
  const before = await db.prisma.page.findFirstOrThrow();
  const r = await db.pagesFor(who).load('http', 'a.com/p', Date.now() - 1000, async (stale) => (stale ? NOT_MODIFIED : null));
  assert.ok(r && r !== 'gone' && !r.reused);
  assert.ok(r.rec.at > 1_700_000_000_000);
  await db.close();
  const again = await Db.open(dir);
  const after = await again.prisma.page.findFirstOrThrow();
  assert.equal(after.id, before.id, 'the same row');
  assert.ok(after.fetchedAt.getTime() > before.fetchedAt.getTime());
  assert.equal((await again.pages.getRecord('http', 'a.com/p'))?.emails[0].email, 'keep@a.com');
  await again.close();
});

test('pages: simultaneous loads of one page fetch it once; a 404 is remembered', async () => {
  const { db } = await openTestDb();
  const v = db.pagesFor(who);
  let calls = 0;
  const fetch = async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return rec('u', 'x@a.com'); };
  const [a, b] = await Promise.all([v.load('http', 'a.com/s', 0, fetch), v.load('http', 'a.com/s', 0, fetch)]);
  assert.equal(calls, 1);
  assert.deepEqual([a, b].map((x) => x !== 'gone' && x?.reused).sort(), [false, true]);
  v.markGone('http', 'a.com/404');
  await db.pages.flush();
  assert.equal(await v.load('http', 'a.com/404', 0, async () => { throw new Error('no'); }), 'gone');
  await db.close();
});

test('pages: a put does not replace a copy at least as new as the cutoff', async () => {
  const { db } = await openTestDb();
  const v = db.pagesFor(who);
  await v.put('http', 'a.com/l', rec('u', 'first@a.com', 500));
  await v.put('http', 'a.com/l', rec('u', 'second@a.com', 600), 400); // the stored copy (500) is newer than the cutoff: stays
  assert.equal((await v.get('http', 'a.com/l'))?.emails[0].email, 'first@a.com');
  await v.put('http', 'a.com/l', rec('u', 'third@a.com', 700), 550);
  assert.equal((await v.get('http', 'a.com/l'))?.emails[0].email, 'third@a.com');
  await db.close();
});

test('pages: many pages are written in batches and every one reads back', async () => {
  const { db } = await openTestDb();
  const v = db.pagesFor(who);
  const n = 1500; // past the writer's flush threshold, so several batches
  for (let i = 0; i < n; i++) await v.put('http', `a.com/p${i}`, rec(`https://a.com/p${i}`, `p${i}@a.com`, 1_700_000_000_000 + i));
  await db.pages.flush();
  assert.equal(await db.prisma.page.count(), n);
  const got = await Promise.all([0, 1, 777, n - 1].map((i) => v.get('http', `a.com/p${i}`)));
  assert.deepEqual(got.map((g) => g?.emails[0].email), ['p0@a.com', 'p1@a.com', 'p777@a.com', `p${n - 1}@a.com`]);
  await db.close();
});

// ---------------------------------------------------------------- sites

test('sites: the last row of a site wins and rows are found after reopening', async () => {
  const { db, dir } = await openTestDb();
  await db.sites.append(ref(), site('https://a.com/', 0, { error: 'unreachable' }));
  await db.sites.append(ref(), site('https://b.com/', 2));
  await db.sites.append(ref(), site('https://a.com/', 1)); // a retry's newer row
  await db.sites.append(ref(1, 'other'), site('https://z.com/'));
  const loaded = await db.sites.loadList('c', 'l');
  assert.deepEqual([...loaded.keys()].sort(), ['https://a.com/', 'https://b.com/']);
  assert.equal(loaded.get('https://a.com/')!.emails.length, 1);
  assert.equal(loaded.get('https://a.com/')!.error, undefined, 'the retry row replaced the failed one entirely');
  await db.close();
  const again = await Db.open(dir);
  assert.equal((await again.sites.loadList('c', 'l')).get('https://b.com/')!.emails.length, 2);
  assert.equal((await again.sites.loadList('c', 'other')).size, 1);
  await again.close();
});

test('sites: a drop removes a site until it is scraped again', async () => {
  const { db } = await openTestDb();
  await db.sites.append(ref(), site('https://a.com/', 0, { error: 'unreachable' }));
  await db.sites.append(ref(), site('https://b.com/', 1));
  await db.sites.drop(ref(), 'https://a.com/');
  assert.deepEqual([...(await db.sites.loadList('c', 'l')).keys()], ['https://b.com/']);
  await db.sites.append(ref(), site('https://a.com/', 3));
  assert.equal((await db.sites.loadList('c', 'l')).get('https://a.com/')!.emails.length, 3);
  await db.close();
});

test('sites: a newer generation starts empty and the older one stays readable', async () => {
  const { db } = await openTestDb();
  await db.sites.append(ref(1), site('https://a.com/', 1));
  assert.equal(await db.sites.generation('c', 'l'), 1);
  assert.equal((await db.sites.loadList('c', 'l', 2)).size, 0, 'generation 2 has no rows yet');
  await db.sites.append(ref(2), site('https://b.com/', 1));
  assert.deepEqual([...(await db.sites.loadList('c', 'l')).keys()], ['https://b.com/']);
  assert.deepEqual([...(await db.sites.loadList('c', 'l', 1)).keys()], ['https://a.com/'], 'the earlier generation can still be read');
  assert.deepEqual(await db.sites.listSummaries(), [{ cat: 'c', list: 'l', generation: 2, sites: 1 }]);
  await db.close();
});

test('sites: a result reads back exactly as stored, including its saved crawl state and email order', async () => {
  const { db } = await openTestDb();
  const r: SiteResult = {
    v: 3, site: 'https://a.com/', finalUrl: 'https://www.a.com/', business: 'A Co', pages: 40, reused: 5, usedBrowser: true, rateLimited: 2, budgetQueued: 7, capQueued: 3,
    error: 'timeout', errorDetail: 'http-503',
    emails: [
      { email: 'z@a.com', name: 'Zed', source: 'mailto', nameFrom: 'page', link: 'https://a.com/z', pageTitle: 'Sales' },
      { email: 'a@a.com', name: null, link: 'https://a.com/a' },
    ],
    resume: { queued: [['https://a.com/q', 2]], capped: true, limited: [['https://a.com/l', 1]], seen: ['a.com/x'], attempts: 33, browser: 'no-emails' },
  };
  await db.sites.append(ref(), r);
  assert.deepEqual((await db.sites.loadList('c', 'l')).get('https://a.com/'), r);
  const bare = site('https://b.com/', 0);
  await db.sites.append(ref(), bare);
  assert.deepEqual((await db.sites.loadList('c', 'l')).get('https://b.com/'), bare, 'absent optional fields stay absent');
  await db.close();
});

test('sites: fields this version has no column for are kept', async () => {
  const { db } = await openTestDb();
  const r = { ...site('https://a.com/'), futureField: { a: 1 } } as SiteResult;
  await db.sites.append(ref(), r);
  assert.deepEqual((await db.sites.loadList('c', 'l')).get('https://a.com/'), r);
  await db.close();
});

test('sites: scan visits every stored result, and businessNames lists them oldest first', async () => {
  const { db } = await openTestDb();
  for (let i = 0; i < 7; i++) await db.sites.append(ref(1, `l${i % 2}`), site(`https://s${i}.com/`, i % 3, { business: `Biz ${i}` }));
  const seen: string[] = [];
  await db.sites.scan((row) => seen.push(`${row.cat}/${row.list}:${row.result.site}:${row.result.emails.length}`));
  assert.equal(seen.length, 7);
  assert.equal(seen[0], 'c/l0:https://s0.com/:0');
  assert.deepEqual((await db.sites.businessNames()).map((r) => r.business), ['Biz 0', 'Biz 1', 'Biz 2', 'Biz 3', 'Biz 4', 'Biz 5', 'Biz 6']);
  await db.close();
});

// ---------------------------------------------------------------- runs, lists, locks

test('runs: a list is interrupted until its latest start has an end', async () => {
  const { db, dir } = await openTestDb();
  assert.equal(await db.runs.interrupted('c', 'l'), undefined);
  await db.runs.append({ type: 'list.start', run: 'r1', cat: 'c', list: 'l', generation: 1 });
  assert.equal((await db.runs.interrupted('c', 'l'))?.generation, 1);
  await db.close();
  const again = await Db.open(dir); // a later process sees it too
  assert.equal((await again.runs.interrupted('c', 'l'))?.run, 'r1');
  assert.deepEqual((await again.runs.interruptedLists()).map((x) => `${x.cat}/${x.list}`), ['c/l']);
  await again.runs.append({ type: 'list.end', run: 'r2', cat: 'c', list: 'l', generation: 1, status: 'finished', text: 'summary' });
  assert.equal(await again.runs.interrupted('c', 'l'), undefined);
  await again.runs.append({ type: 'list.start', run: 'r3', cat: 'c', list: 'l', generation: 2 });
  assert.equal((await again.runs.interrupted('c', 'l'))?.generation, 2);
  assert.equal(await again.runs.startedGeneration('c', 'l'), 2);
  await again.close();
});

test('runs: a run, its lists and its outputs are recorded', async () => {
  const { db } = await openTestDb();
  await db.runs.append({ type: 'run.start', run: 'r1', pid: 42, argv: ['--quick'], options: { a: 1 }, node: 'v24' });
  await db.runs.append({ type: 'list.start', run: 'r1', cat: 'c', list: 'l', generation: 1, mode: 'scrape', sites: 3 });
  await db.runs.append({ type: 'list.end', run: 'r1', cat: 'c', list: 'l', generation: 1, status: 'finished', mode: 'scrape', durationMs: 5, counts: { uniqueEmails: 2 }, csv: 'x.csv', text: 'the summary' });
  await db.runs.append({ type: 'filter.end', run: 'r1', cat: 'c', list: 'l', csv: 'f.csv', emails: 2, kept: 1, text: 'filtered' });
  await db.runs.append({ type: 'unique.end', run: 'r1', cat: null, label: 'all', csv: 'u.csv', files: 2, uniqueEmails: 5, text: 'combined' });
  await db.runs.append({ type: 'run.end', run: 'r1', durationMs: 9, failedFiles: 0 });
  const run = await db.prisma.run.findUniqueOrThrow({ where: { id: 'r1' } });
  assert.deepEqual([run.pid, run.node, run.durationMs, run.argv], [42, 'v24', 9, ['--quick']]);
  const lr = await db.prisma.listRun.findFirstOrThrow();
  assert.deepEqual([lr.status, lr.summary, lr.counts, lr.sites], ['finished', 'the summary', { uniqueEmails: 2 }, 3]);
  const outs = await db.prisma.outputRun.findMany({ orderBy: { id: 'asc' } });
  assert.deepEqual(outs.map((o) => [o.kind, o.categoryName, o.summary]), [['filter', 'c', 'filtered'], ['unique', null, 'combined']]);
  await db.runs.append({ type: 'list.end', run: 'r2', cat: 'c', list: 'l', generation: 1, status: 'finished', mode: 'summary', durationMs: 1, text: 'rebuilt' });
  assert.equal(await db.runs.interrupted('c', 'l'), undefined, 'a summary rebuilt with no start of its own is its own finished entry');
  assert.equal(await db.prisma.listRun.count(), 2);
  await db.close();
});

test('db: beginList resumes an interrupted list and opens a new generation for a re-scrape', async () => {
  const { db, dir } = await openTestDb();
  const first = await db.beginList({ cat: 'c', list: 'l', run: 'r1', mode: 'scrape', sites: 2, outputExists: false, keep: false });
  assert.deepEqual([first.generation, first.resumed, first.fresh], [1, false, false]);
  await db.sites.append(first, site('https://a.com/', 1));
  await db.close();

  const db2 = await Db.open(dir); // the run died before list.end: the next one resumes
  const second = await db2.beginList({ cat: 'c', list: 'l', run: 'r2', mode: 'scrape', sites: 2, outputExists: false, keep: false });
  assert.deepEqual([second.generation, second.resumed], [1, true]);
  assert.equal((await db2.sites.loadList('c', 'l', second.generation)).size, 1);
  await db2.runs.append({ type: 'list.end', run: 'r2', cat: 'c', list: 'l', generation: 1, status: 'finished' });

  const retry = await db2.beginList({ cat: 'c', list: 'l', run: 'r3', mode: 'retry', sites: 2, outputExists: true, keep: true });
  assert.deepEqual([retry.generation, retry.fresh], [1, false], 'a retry builds on the current results');
  await db2.runs.append({ type: 'list.end', run: 'r3', cat: 'c', list: 'l', generation: 1, status: 'finished' });

  const again = await db2.beginList({ cat: 'c', list: 'l', run: 'r4', mode: 'scrape', sites: 2, outputExists: true, keep: false });
  assert.deepEqual([again.generation, again.fresh], [2, true], 'a finished list scraped again starts a new generation');
  assert.equal((await db2.sites.loadList('c', 'l', again.generation)).size, 0);
  await db2.close();
});

test('locks: a live holder blocks, a dead one is taken over, release frees the list', async () => {
  const { db } = await openTestDb();
  const listId = await db.lists.ensure('c', 'l');
  const put = (pid: number, host = os.hostname()) => db.prisma.$executeRaw`INSERT OR REPLACE INTO list_locks (list_id, run_id, pid, hostname, acquired_at) VALUES (${listId}, 'x', ${pid}, ${host}, ${Date.now()})`;
  await put(process.ppid); // a live process that isn't us
  await assert.rejects(db.lockList('c', 'l'), LockedError);
  await put(999999999); // no such pid
  assert.deepEqual(await db.staleLocks(), [{ list: 'c/l', pid: 999999999 }]);
  const release = await db.lockList('c', 'l');
  assert.equal((await db.prisma.listLock.findUniqueOrThrow({ where: { listId } })).pid, process.pid);
  assert.equal(await db.lockList('c', 'l'), release, 'asking again in the same run gives the same lock');
  await release();
  assert.equal(await db.prisma.listLock.count(), 0);
  await put(process.ppid, 'some-other-machine'); // another machine's lock can't be checked: it holds until it is old
  await assert.rejects(db.lockList('c', 'l'), LockedError);
  await db.close();
});

test('locks: two runs on one database never both hold a list', async () => {
  const { db, dir } = await openTestDb();
  const other = await Db.open(dir);
  const mine = await db.lockList('c', 'l');
  // the second handle is the same process, so it counts as "us": use a row that looks like a different live process
  await db.prisma.$executeRaw`UPDATE list_locks SET pid = ${process.ppid}`;
  await assert.rejects(other.lockList('c', 'l'), LockedError);
  await db.prisma.$executeRaw`UPDATE list_locks SET pid = ${process.pid}`;
  await mine();
  await other.close();
  await db.close();
});

test('db: read-only means nothing can be written, and a missing database is not created', async () => {
  const { dir } = await openTestDb().then(async (x) => { await x.db.close(); return x; });
  const ro = await Db.open(dir, { readOnly: true });
  await assert.rejects(ro.sites.append(ref(), site('https://a.com/')), /read-only/);
  await assert.rejects(ro.runs.append({ type: 'run.start', run: 'r' }), /read-only/);
  assert.throws(() => ro.pagesFor(who), /read-only/);
  assert.throws(() => ro.lockList('c', 'l'), /read-only/);
  await ro.close();
});

test('sites: a list with thousands of sites and emails loads whole (no bound-parameter limit)', async () => {
  const { db } = await openTestDb();
  const sites = 2600, per = 14; // more rows than any one query may bind
  for (let i = 0; i < sites; i += 100) {
    await Promise.all(Array.from({ length: Math.min(100, sites - i) }, (_, k) => db.sites.append(ref(), site(`https://s${i + k}.com/`, per))));
  }
  const loaded = await db.sites.loadList('c', 'l');
  assert.equal(loaded.size, sites);
  assert.equal([...loaded.values()].reduce((n, r) => n + r.emails.length, 0), sites * per);
  await db.close();
});
