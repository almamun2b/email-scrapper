import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PageRecord, Provenance } from '../src/db/pages-repo.js';
import { Db } from '../src/db/open.js';
import { main, parseArgs } from '../scripts/clear-pages.js';
import { openTestDb } from './helpers/db.js';

const who: Provenance = { cat: 'c', list: 'l', run: 'r1', site: 'https://a.com/' };
const rec = (url: string, at: number): PageRecord => ({ url, emails: [{ email: 'x@a.com', name: null }], links: [], at });
const DAY = 86_400_000;

async function seeded() {
  const { db, dir } = await openTestDb();
  const v = db.pagesFor(who);
  await v.put('http', 'a.com/old', rec('https://a.com/old', Date.now() - 100 * DAY));
  await v.put('browser', 'a.com/old', rec('https://a.com/old', Date.now() - 50 * DAY));
  await v.put('http', 'a.com/new', rec('https://a.com/new', Date.now()));
  v.markGone('http', 'a.com/gone', Date.now() - 40 * DAY);
  await db.pages.flush();
  return { db, dir };
}

test('clear-pages: count and deleteOlderThan only touch pages older than the cutoff', async () => {
  const { db } = await seeded();
  try {
    await db.sites.append({ cat: 'c', list: 'l', generation: 1, run: 'r' }, { site: 'https://a.com/', finalUrl: 'https://a.com/', business: 'A', pages: 1, usedBrowser: false, emails: [] });
    assert.deepEqual((await db.pages.count(null)).stored, { http: 3, browser: 1, gone: 1, total: 4 });
    assert.deepEqual((await db.pages.count(null)).matching, { http: 3, browser: 1, gone: 1, total: 4 });
    const cutoff = Date.now() - 45 * DAY;
    assert.deepEqual((await db.pages.count(cutoff)).matching, { http: 1, browser: 1, gone: 0, total: 2 });
    assert.deepEqual((await db.pages.count(Date.now() - 30 * DAY)).matching, { http: 2, browser: 1, gone: 1, total: 3 });
    const seen: number[] = [];
    assert.equal(await db.pages.deleteOlderThan(cutoff, (n) => seen.push(n), 1), 2);
    assert.deepEqual(seen, [1, 2], 'deleted in batches');
    assert.ok(await db.pages.getRecord('http', 'a.com/new'));
    assert.equal(await db.pages.getRecord('http', 'a.com/old'), undefined);
    assert.equal((await db.pages.count(null)).stored.total, 2);
    assert.equal(await db.pages.deleteOlderThan(null), 2);
    assert.equal((await db.pages.count(null)).stored.total, 0);
    assert.equal((await db.sites.loadList('c', 'l', 1)).size, 1, 'site results stay');
  } finally {
    await db.close();
  }
});

test('clear-pages: without --write nothing is deleted; with it the pages go and the file is vacuumed', async () => {
  const { db, dir } = await seeded();
  await db.close();
  const out: string[] = [];
  assert.equal(await main(['--older-than'], dir, (s) => out.push(s)), 0);
  assert.match(out.join('\n'), /dry run/);
  let check = await Db.open(dir, { readOnly: true });
  assert.equal((await check.pages.count(null)).stored.total, 4);
  await check.close();

  assert.equal(await main(['--older-than=45', '--write'], dir, (s) => out.push(s)), 0);
  check = await Db.open(dir, { readOnly: true });
  assert.equal((await check.pages.count(null)).stored.total, 2);
  await check.close();
  assert.equal(await main(['--all', '--write', '--no-vacuum'], dir, (s) => out.push(s)), 0);
  check = await Db.open(dir, { readOnly: true });
  assert.equal((await check.pages.count(null)).stored.total, 0);
  await check.close();
});

test('clear-pages: refuses to delete while another live run holds a list lock', async () => {
  const { db, dir } = await seeded();
  const listId = await db.lists.ensure('c', 'busy');
  await db.prisma.$executeRaw`INSERT INTO list_locks (list_id, run_id, pid, hostname, acquired_at) VALUES (${listId}, 'other', ${process.ppid}, ${(await import('node:os')).hostname()}, ${Date.now()})`;
  await db.close();
  const out: string[] = [];
  assert.equal(await main(['--all', '--write'], dir, (s) => out.push(s)), 1);
  assert.match(out.join('\n'), /refused: a scrape is running \(c\/busy/);
  const check = await Db.open(dir, { readOnly: true });
  assert.equal((await check.pages.count(null)).stored.total, 4);
  await check.close();
});

test('clear-pages: arguments', () => {
  assert.deepEqual(parseArgs(['--older-than']), { all: false, days: 30, write: false, vacuum: true, help: false });
  assert.equal((parseArgs(['--older-than', '7']) as { days: number }).days, 7);
  assert.equal((parseArgs(['--older-than=90', '--write']) as { days: number }).days, 90);
  assert.match(parseArgs([]) as string, /exactly one/);
  assert.match(parseArgs(['--all', '--older-than']) as string, /exactly one/);
  assert.match(parseArgs(['--older-than=x']) as string, /number of days/);
  assert.match(parseArgs(['--bogus']) as string, /unknown option/);
});
