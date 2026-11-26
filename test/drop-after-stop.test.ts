import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { SiteResult } from '../src/crawler.js';
import { Db } from '../src/db/open.js';
import { main, readStops } from '../scripts/drop-after-stop.js';
import { openTestDb } from './helpers/db.js';

const site = (url: string, emails: string[] = []): SiteResult => ({
  site: url, finalUrl: url, business: 'B', pages: 3, usedBrowser: false,
  emails: emails.map((email) => ({ email, name: null, link: url })) as SiteResult['emails'],
});

const STOP = Date.parse('2026-11-26T06:29:05.000Z');

/** Run r1 was stopped at STOP: one row before it, two after (one of them later stored again by run r2). */
async function setup() {
  const { db, dir } = await openTestDb();
  const logDir = path.join(dir, 'logs');
  fs.mkdirSync(logDir);
  fs.writeFileSync(path.join(logDir, 'scraper-2026-11-26.log'), [
    JSON.stringify({ level: 30, time: '2026-11-26T06:28:00.000Z', runId: 'r1', msg: '[1/3] a.com.au — 1 emails' }),
    JSON.stringify({ level: 40, time: new Date(STOP).toISOString(), runId: 'r1', signal: 'SIGINT', msg: 'SIGINT received, shutting down (re-run the same command to resume from the cache)' }),
    'not json',
  ].join('\n'));
  const inDir = path.join(dir, 'websites');
  fs.mkdirSync(path.join(inDir, 'parks'), { recursive: true });
  fs.writeFileSync(path.join(inDir, 'parks', 'list.au.csv'), 'website\na.com.au\nb.com.au\nc.com.au\n');
  const who = { cat: 'parks', list: 'list.au', run: 'r1' };
  await db.beginList({ ...who, mode: 'scrape', sites: 3, outputExists: false, keep: false });
  await db.sites.append({ ...who, generation: 1 }, site('https://a.com.au/', ['info@a.com.au']), STOP - 60_000);
  await db.sites.append({ ...who, generation: 1 }, site('https://b.com.au/'), STOP + 800);
  await db.sites.append({ ...who, generation: 1 }, site('https://c.com.au/'), STOP + 900);
  await db.sites.append({ ...who, run: 'r2', generation: 1 }, site('https://c.com.au/', ['info@c.com.au']), STOP + 3_600_000); // redone since
  await db.close();
  return { dir, logDir, inDir };
}

test('drop-after-stop: reads the stop times from the logs', async () => {
  const { logDir } = await setup();
  assert.deepEqual(readStops(logDir), [{ run: 'r1', at: STOP, signal: 'SIGINT' }]);
});

test('drop-after-stop: a dry run lists only the current rows written after the stop; --write drops them', async () => {
  const { dir, logDir, inDir } = await setup();
  const lines: string[] = [];
  assert.equal(await main([], { logDir, outDir: dir, inDir }, (s) => lines.push(s)), 0);
  const text = lines.join('\n');
  assert.match(text, /1 site result\(s\) stored after one/);
  assert.match(text, /https:\/\/b\.com\.au\/ — 0 emails, 3 pages \(run r1, 0\.8 s after the stop\)/);
  assert.doesNotMatch(text, /a\.com\.au|c\.com\.au/);
  let db = await Db.open(dir, { readOnly: true });
  assert.equal((await db.sites.loadList('parks', 'list.au')).size, 3, 'a dry run writes nothing');
  await db.close();

  lines.length = 0;
  assert.equal(await main(['--write', '--no-backup'], { logDir, outDir: dir, inDir }, (s) => lines.push(s)), 0);
  assert.match(lines.join('\n'), /npm run scrape -- .*websites\/parks\/list\.au\.csv/, 'the list is still interrupted: a plain scrape resumes it');
  db = await Db.open(dir, { readOnly: true });
  assert.deepEqual([...(await db.sites.loadList('parks', 'list.au')).keys()].sort(), ['https://a.com.au/', 'https://c.com.au/']);
  await db.close();
});
