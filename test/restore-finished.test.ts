import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SiteResult } from '../src/crawler.js';
import { Db } from '../src/db/open.js';
import { main } from '../scripts/restore-finished.js';
import { openTestDb } from './helpers/db.js';

const site = (url: string): SiteResult => ({ site: url, finalUrl: url, business: 'B', pages: 1, usedBrowser: false, emails: [] });

/** `done` finished once (run r1); a retry (r2) was stopped and plain runs (r3, r4) resumed and stopped it again. `fresh` never finished. */
async function setup() {
  const { db, dir } = await openTestDb();
  const done = { cat: 'parks', list: 'done.au' };
  await db.beginList({ ...done, run: 'r1', mode: 'scrape', sites: 2, outputExists: false, keep: false });
  await db.sites.append({ ...done, generation: 1, run: 'r1' }, site('https://a.com.au/'));
  await db.runs.append({ type: 'list.end', run: 'r1', ...done, generation: 1, status: 'finished', mode: 'scrape', durationMs: 5, counts: { uniqueEmails: 0 }, text: 'summary r1' });
  for (const [run, mode, keep] of [['r2', 'retry failed', true], ['r3', 'scrape', false], ['r4', 'scrape', false]] as const) {
    await db.beginList({ ...done, run, mode, sites: 2, outputExists: true, keep });
  }
  const fresh = { cat: 'parks', list: 'fresh.au' };
  await db.beginList({ ...fresh, run: 'r5', mode: 'scrape', sites: 2, outputExists: false, keep: false });
  await db.close();
  return dir;
}

test('a stopped retry on a finished list: discardStart makes it finished again, a first scrape stays interrupted', async () => {
  const { db } = await openTestDb();
  const who = { cat: 'parks', list: 'a.au' };
  await db.beginList({ ...who, run: 'r1', mode: 'scrape', sites: 1, outputExists: false, keep: false });
  await db.runs.append({ type: 'list.end', run: 'r1', ...who, generation: 1, status: 'finished', mode: 'scrape', text: 'summary r1' });
  const begun = await db.beginList({ ...who, run: 'r2', mode: 'retry failed', sites: 1, outputExists: true, keep: true });
  assert.equal(begun.resumed, false);
  assert.ok(await db.runs.interrupted(who.cat, who.list), 'the retry is unfinished while it runs');
  assert.equal(await db.runs.discardStart('r2', who.cat, who.list), 1);
  assert.equal(await db.runs.interrupted(who.cat, who.list), undefined, 'finished again');
  assert.equal(await db.runs.discardStart('r2', who.cat, who.list), 0, 'nothing left to discard');
  assert.equal((await db.runs.latestEnds()).find((e) => e.list === 'a.au')?.status, 'finished', 'its earlier summary is still the latest');

  const first = { cat: 'parks', list: 'b.au' };
  await db.beginList({ ...first, run: 'r3', mode: 'scrape', sites: 1, outputExists: false, keep: false });
  assert.equal(await db.runs.discardStart('r9', first.cat, first.list), 0, 'another run\'s start is left alone');
  assert.ok(await db.runs.interrupted(first.cat, first.list));
  await db.close();
});

test('restore-finished: a dry run lists the lists, --write restores only those that finished before', async () => {
  const dir = await setup();
  const lines: string[] = [];
  assert.equal(await main([], { outDir: dir }, (s) => lines.push(s)), 0);
  const text = lines.join('\n');
  assert.match(text, /1 list\(s\) finished before/);
  assert.match(text, /parks\/done\.au: .* 3 unfinished start\(s\) since/);
  assert.match(text, /never finished a scrape and stay as they are: parks\/fresh\.au/);
  let db = await Db.open(dir, { readOnly: true });
  assert.equal((await db.runs.interruptedLists()).length, 2, 'a dry run writes nothing');
  await db.close();

  lines.length = 0;
  assert.equal(await main(['--write', '--no-backup'], { outDir: dir }, (s) => lines.push(s)), 0);
  assert.match(lines.join('\n'), /restored 1 list\(s\) to finished \(3 unfinished start\(s\) removed\)/);
  db = await Db.open(dir, { readOnly: true });
  assert.deepEqual((await db.runs.interruptedLists()).map((l) => l.list), ['fresh.au']);
  assert.deepEqual([...(await db.sites.loadList('parks', 'done.au')).keys()], ['https://a.com.au/'], 'stored sites are untouched');
  await db.close();
});

test('restore-finished --category limits it to those folders', async () => {
  const dir = await setup();
  const lines: string[] = [];
  assert.equal(await main(['--category=other'], { outDir: dir }, (s) => lines.push(s)), 0);
  assert.match(lines.join('\n'), /^0 list\(s\)/);
});
