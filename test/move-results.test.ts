import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { SiteResult } from '../src/crawler.js';
import { Db } from '../src/db/open.js';
import { main, parseArgs } from '../scripts/move-results.js';
import { openTestDb } from './helpers/db.js';

const site = (url: string, emails: string[]): SiteResult => ({
  site: url, finalUrl: url, business: 'B', pages: 3, usedBrowser: false,
  emails: emails.map((email) => ({ email, name: null, link: url })) as SiteResult['emails'],
});

/** results dir with a retired category `old` (two lists, one unfinished, inputs gone) and websites/new/ re-sorting its sites. */
async function setup() {
  const { db, dir } = await openTestDb();
  const inDir = path.join(dir, 'websites');
  fs.mkdirSync(path.join(inDir, 'new'), { recursive: true });
  const a = { cat: 'old', list: 'a.au', run: 'r1' };
  const b = { cat: 'old', list: 'b.au', run: 'r1' };
  for (const l of [a, b]) await db.beginList({ ...l, mode: 'scrape', sites: 2, outputExists: false, keep: false });
  await db.sites.append({ ...a, generation: 1 }, site('https://www.zoo.com.au/', ['info@zoo.com.au']));
  await db.sites.append({ ...a, generation: 1 }, site('https://hotel.com.au/', ['stay@hotel.com.au']));
  await db.sites.append({ ...b, generation: 1 }, site('https://zoo.com.au/', ['info@zoo.com.au', 'events@zoo.com.au']));
  await db.sites.append({ ...b, generation: 1 }, site('https://gone.com.au/', ['x@gone.com.au']));
  await db.runs.append({ type: 'list.end', run: 'r1', cat: 'old', list: 'a.au', generation: 1, status: 'finished', mode: 'scrape', durationMs: 1 });
  // b.au stays unfinished (interrupted)
  fs.writeFileSync(path.join(inDir, 'new', 'zoos.au.csv'), 'name,website\nZoo,http://zoo.com.au\nNew Park,newpark.com.au\n');
  fs.writeFileSync(path.join(inDir, 'new', 'stays.au.csv'), 'name,website\nHotel,https://www.hotel.com.au/\n');
  fs.writeFileSync(path.join(inDir, 'new', 'done.au.csv'), 'name,website\nHotel,hotel.com.au\n');
  fs.mkdirSync(path.join(dir, 'emails', 'new'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'emails', 'new', 'done.au.csv'), 'name,email,website,link\n'); // already scraped
  await db.close();
  return { dir, inDir };
}

test('move-results: parseArgs', () => {
  assert.equal(typeof parseArgs([]), 'string');
  assert.equal(typeof parseArgs(['--from=a', '--to=a']), 'string');
  assert.equal(typeof parseArgs(['--from=a', '--to=b', '--bogus']), 'string');
  assert.deepEqual(parseArgs(['--from=a,c', '--to=b', '--write', '--no-backup']), { from: ['a', 'c'], to: ['b'], write: true, backup: false, help: false });
});

test('move-results: dry run writes nothing; --write moves matching sites, merges copies, closes the unfinished source', async () => {
  const { dir, inDir } = await setup();
  const out: string[] = [];
  assert.equal(await main(['--from=old', '--to=new'], { inDir, outDir: dir }, (s) => out.push(s)), 0);
  assert.match(out.join('\n'), /new\/zoos\.au: 1 site results to move/);
  assert.match(out.join('\n'), /new\/done\.au: skipped \(already has an output CSV\)/);
  assert.match(out.join('\n'), /no list under new holds: 1 \(e\.g\. https:\/\/gone\.com\.au\/\)/);
  let db = await Db.open(dir);
  assert.equal((await db.sites.loadList('new', 'zoos.au')).size, 0, 'dry run stored nothing');
  await db.close();

  out.length = 0;
  assert.equal(await main(['--from=old', '--to=new', '--write'], { inDir, outDir: dir }, (s) => out.push(s)), 0);
  assert.match(out.join('\n'), /moved 2 site results; closed 1 source list/);
  const backups = fs.readdirSync(path.join(dir, 'db')).filter((f) => f.startsWith('scraper.backup-'));
  assert.equal(backups.length, 1, 'a backup copy was made first');

  db = await Db.open(dir);
  try {
    const zoos = await db.sites.loadList('new', 'zoos.au');
    assert.deepEqual([...zoos.keys()], ['http://zoo.com.au/'], "stored under the target's own URL for the site");
    assert.deepEqual(zoos.get('http://zoo.com.au/')!.emails.map((e) => e.email), ['info@zoo.com.au', 'events@zoo.com.au'], 'both copies merged');
    assert.deepEqual([...(await db.sites.loadList('new', 'stays.au')).keys()], ['https://www.hotel.com.au/'], 'matched across www. and stored as the target writes it');
    assert.equal((await db.sites.loadList('new', 'done.au')).size, 0, 'a list with an output is left alone');
    // The next scrape of the target resumes nothing and opens generation 1, where the moved site counts as done.
    const begun = await db.beginList({ cat: 'new', list: 'zoos.au', run: 'r2', mode: 'scrape', sites: 2, outputExists: false, keep: false });
    assert.equal(begun.generation, 1);
    assert.equal(begun.fresh, false);
    assert.ok((await db.sites.loadList('new', 'zoos.au', 1)).has('http://zoo.com.au/'));
    assert.equal(await db.runs.interrupted('old', 'b.au'), undefined, 'the unfinished source list is closed');
    const end = await db.prisma.listRun.findFirst({ where: { list: { name: 'b.au' } }, orderBy: { id: 'desc' } });
    assert.equal(end?.status, 'moved');
    assert.match(end?.summary ?? '', /moved by db:move-results .* to new\/zoos\.au/);
    assert.equal((await db.sites.loadList('old', 'b.au')).size, 2, 'source rows stay');
  } finally {
    await db.close();
  }

  out.length = 0;
  assert.equal(await main(['--from=old', '--to=new', '--write', '--no-backup'], { inDir, outDir: dir }, (s) => out.push(s)), 0);
  assert.match(out.join('\n'), /zoos\.au: 0 site results to move, 1 already stored/);
  assert.match(out.join('\n'), /nothing to write/, 'running it again changes nothing');
});

test('move-results: an unfinished source whose input still exists is not closed', async () => {
  const { dir, inDir } = await setup();
  fs.mkdirSync(path.join(inDir, 'old'));
  fs.writeFileSync(path.join(inDir, 'old', 'b.au.csv'), 'website\nzoo.com.au\n');
  assert.equal(await main(['--from=old', '--to=new', '--write', '--no-backup'], { inDir, outDir: dir }, () => {}), 0);
  const db = await Db.open(dir);
  try {
    assert.ok(await db.runs.interrupted('old', 'b.au'), 'it can still be resumed');
  } finally {
    await db.close();
  }
});
