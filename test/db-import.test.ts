import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { importJsonl } from '../src/db/importer.js';
import { Db } from '../src/db/open.js';
import { dbFiles } from '../src/paths.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'db-import-'));

const page = (key: string, at: number, email: string, extra = '') =>
  `{"version":2,"pageKey":"${key}","mode":"http","fetchedAt":${at},"host":"${key.split('/')[0]}","cat":"c","list":"l","site":"https://a.com/","run":"r1","page":{"url":"https://${key}","emails":[{"email":"${email}","name":null}],"links":["/x","/y"],"at":${at}${extra}}}`;
const v1page = (key: string, at: number, email: string) =>
  `{"v":1,"k":"${key}","m":"browser","a":${at},"host":"a.com","cat":"old","list":null,"site":null,"run":"legacy","d":{"url":"https://${key}","emails":[{"email":"${email}","name":null}],"links":[],"at":${at}}}`;
const gone = (key: string, at: number) => `{"version":2,"pageKey":"${key}","mode":"http","fetchedAt":${at},"host":"a.com","cat":"c","list":"l","site":null,"run":"r1","gone":1}`;
const result = (site: string, emails: string[]) => ({ site, finalUrl: site, business: 'Biz', emails: emails.map((email) => ({ email, name: null, link: site })), pages: 1, usedBrowser: false });
const siteRow = (list: string, generation: number, site: string, emails: string[], at = 1) => JSON.stringify({ version: 2, type: 'site', cat: 'c', list, generation, run: 'r1', writtenAt: at, site, result: result(site, emails) });
const drop = (list: string, generation: number, site: string) => JSON.stringify({ version: 2, type: 'drop', cat: 'c', list, generation, run: 'r1', writtenAt: 9, site });
const v1site = (list: string, site: string, email: string) => JSON.stringify({ v: 1, t: 'site', cat: 'old', list, g: 1, run: 'legacy', a: 5, site, r: result(site, [email]) });
const ev = (e: Record<string, unknown>) => JSON.stringify({ version: 2, ts: new Date(Number(e.at)).toISOString(), ...e });

function fixture(dir: string): void {
  const f = dbFiles(dir);
  fs.mkdirSync(f.dir, { recursive: true });
  fs.writeFileSync(f.pages, [
    page('a.com/1', 1_700_000_000_001, 'old@a.com'),
    page('a.com/2', 1_700_000_000_002, 'two@a.com', ',"title":"Two","etag":"E"'),
    page('a.com/1', 1_700_000_000_900, 'new@a.com'), // a newer copy of /1: the older line is not imported
    v1page('a.com/old', 1_700_000_000_003, 'v1@a.com'),
    gone('a.com/404', 1_700_000_000_004),
    '{"version":2,"pageKey":"a.com/cut","mode":"http","fetchedAt":1700000000005,"host":"a.com","page":{"url":"cut', // cut off by a crash
    page('a.com/after', 1_700_000_000_006, 'after@a.com'),
  ].join('\n') + '\n');
  fs.writeFileSync(f.sites, [
    siteRow('l', 1, 'https://a.com/', ['one@a.com']),
    siteRow('l', 1, 'https://b.com/', ['b@b.com']),
    siteRow('l', 1, 'https://a.com/', ['one@a.com', 'two@a.com']), // a later row of the same site wins
    drop('l', 1, 'https://b.com/'),
    siteRow('l', 2, 'https://c.com/', ['c@c.com']),
    v1site('legacy-list', 'https://old.com/', 'o@old.com'),
  ].join('\n') + '\n');
  fs.writeFileSync(f.runs, [
    ev({ type: 'run.start', run: 'r1', at: 1000, pid: 7, argv: ['x'], options: {}, node: 'v24' }),
    ev({ type: 'list.start', run: 'r1', at: 1001, cat: 'c', list: 'l', generation: 1, mode: 'scrape', sites: 2 }),
    ev({ type: 'list.end', run: 'r1', at: 1002, cat: 'c', list: 'l', generation: 1, status: 'finished', text: 'done', counts: { uniqueEmails: 2 } }),
    ev({ type: 'list.start', run: 'r1', at: 1003, cat: 'c', list: 'l', generation: 2, mode: 'scrape', sites: 1 }), // never ended: interrupted
    ev({ type: 'unique.end', run: 'r1', at: 1004, cat: 'c', label: 'c', text: 'u', csv: 'u.csv' }),
    JSON.stringify({ v: 1, t: 'list.start', run: 'old', a: 5, cat: 'old', list: 'chains', g: 1 }), // version 1 names
    '{"version":2,"type":"run.end","ru', // cut off
    ev({ type: 'run.end', run: 'r1', at: 1005, durationMs: 5, failedFiles: 0 }),
  ].join('\n') + '\n');
}

test('import: pages, sites and history come across, newest copies win, damaged lines are left out', async () => {
  const dir = tmp();
  fixture(dir);
  const db = await Db.open(dir);
  try {
    const report = await importJsonl(db, dbFiles(dir));
    assert.equal(report.pages.imported, 5);
    assert.equal(report.pages.superseded, 1);
    assert.equal(report.pages.damaged, 1);
    assert.equal((await db.pages.getRecord('http', 'a.com/1'))?.emails[0].email, 'new@a.com', 'the newest copy of a page wins');
    const two = await db.pages.getRecord('http', 'a.com/2');
    assert.deepEqual([two?.title, two?.etag, two?.links], ['Two', 'E', ['/x', '/y']]);
    assert.equal((await db.pages.getRecord('browser', 'a.com/old'))?.emails[0].email, 'v1@a.com', 'a version 1 line');
    assert.equal(await db.pages.has('http', 'a.com/404'), 1_700_000_000_004, 'a known 404 is remembered');
    assert.equal(await db.pages.getRecord('http', 'a.com/404'), undefined);
    assert.equal(await db.pages.has('http', 'a.com/cut'), undefined);
    assert.ok(await db.pages.getRecord('http', 'a.com/after'), 'a page after the damaged line is still imported');

    assert.deepEqual([...(await db.sites.loadList('c', 'l', 1)).entries()].map(([s, r]) => [s, r.emails.length]), [['https://a.com/', 2]], 'the later row wins and the drop removed b.com');
    assert.deepEqual([...(await db.sites.loadList('c', 'l')).keys()], ['https://c.com/'], 'generation 2 is the current one');
    assert.equal((await db.sites.loadList('old', 'legacy-list', 1)).get('https://old.com/')?.emails[0].email, 'o@old.com', 'a version 1 row');

    assert.deepEqual((await db.runs.interruptedLists()).map((l) => `${l.cat}/${l.list}:${l.start.generation}`), ['c/l:2', 'old/chains:1']);
    assert.equal((await db.prisma.run.findUniqueOrThrow({ where: { id: 'r1' } })).durationMs, 5);
    assert.equal((await db.prisma.outputRun.findFirstOrThrow()).summary, 'u');
    assert.equal(await db.generation('c', 'l'), 2);
  } finally {
    await db.close();
  }
});

test('import: running it again changes nothing, and a later run picks up only what was appended', async () => {
  const dir = tmp();
  fixture(dir);
  const files = dbFiles(dir);
  const db = await Db.open(dir);
  try {
    await importJsonl(db, files);
    const counts = async () => [await db.prisma.page.count(), await db.prisma.siteResult.count(), await db.prisma.listRun.count(), await db.prisma.run.count()];
    const before = await counts();
    const again = await importJsonl(db, files);
    assert.deepEqual([again.history.skipped, again.sites.skipped, again.pages.skipped], [true, true, true]);
    assert.deepEqual(await counts(), before);

    fs.appendFileSync(files.pages, page('a.com/late', 1_700_000_001_000, 'late@a.com') + '\n');
    fs.appendFileSync(files.sites, siteRow('l', 2, 'https://d.com/', ['d@d.com']) + '\n');
    const more = await importJsonl(db, files);
    assert.equal(more.pages.imported, 1);
    assert.equal(more.sites.rows, 1);
    assert.ok(await db.pages.getRecord('http', 'a.com/late'));
    assert.deepEqual([...(await db.sites.loadList('c', 'l')).keys()].sort(), ['https://c.com/', 'https://d.com/']);
    assert.equal((await counts())[2], before[2], 'history was not imported twice');
  } finally {
    await db.close();
  }
});

test('import: the old files are never changed', async () => {
  const dir = tmp();
  fixture(dir);
  const files = dbFiles(dir);
  const snap = () => [files.pages, files.sites, files.runs].map((f) => fs.readFileSync(f, 'utf8'));
  const before = snap();
  const db = await Db.open(dir);
  await importJsonl(db, files);
  await db.close();
  assert.deepEqual(snap(), before);
});
