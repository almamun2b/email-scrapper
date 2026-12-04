import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildReport, main, parseArgs } from '../scripts/status.js';
import type { SiteResult } from '../src/crawler.js';
import { readSites } from '../src/input.js';
import { openTestDb } from './helpers/db.js';

const csv = (dir: string, rel: string, hosts: string[]) => {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `website\n${hosts.map((h) => `https://${h}/`).join('\n')}\n`);
  return f;
};
const site = (s: string, over: Partial<SiteResult> = {}): SiteResult => ({ site: s, finalUrl: s, business: 'B', pages: 1, usedBrowser: false, emails: [], ...over });

/** websites/ with five lists in cat-a and one in cat-b, and a database that puts each in a different state. */
async function seeded() {
  const { db, dir } = await openTestDb();
  const inDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-in-'));
  const sitesOf = (rel: string, hosts: string[]) => readSites(csv(inDir, rel, hosts)).sites;
  const done = sitesOf('cat-a/done.csv', ['d1.com', 'd2.com']);
  const grown = sitesOf('cat-a/grown.csv', ['g1.com', 'g2.com']);
  const part = sitesOf('cat-a/part.csv', ['p1.com', 'p2.com']);
  const run = sitesOf('cat-a/run.csv', ['r1.com', 'r2.com', 'r3.com']);
  sitesOf('cat-a/new.csv', ['n1.com']);
  sitesOf('cat-b/other.csv', ['o1.com']);
  const out = (cat: string, name: string) => { fs.mkdirSync(path.join(dir, 'emails', cat), { recursive: true }); fs.writeFileSync(path.join(dir, 'emails', cat, `${name}.csv`), 'name,email,website,link\n'); };
  const who = (list: string) => ({ cat: 'cat-a', list, generation: 1, run: 'r1' });
  const finish = async (list: string, uniqueEmails: number) => {
    await db.runs.append({ type: 'list.start', run: 'r1', cat: 'cat-a', list, generation: 1, mode: 'scrape', sites: 2 });
    await db.runs.append({ type: 'list.end', run: 'r1', cat: 'cat-a', list, generation: 1, status: 'finished', mode: 'scrape', counts: { uniqueEmails }, reasons: { unreachable: 1 } });
  };
  await db.sites.append(who('done'), site(done[0], { emails: [{ email: 'a@d1.com', name: '', link: 'https://d1.com/' }] }));
  await db.sites.append(who('done'), site(done[1], { error: 'unreachable' }));
  out('cat-a', 'done'); await finish('done', 7);
  await db.sites.append(who('grown'), site(grown[0]));
  out('cat-a', 'grown'); await finish('grown', 0);
  await db.sites.append(who('part'), site(part[0]));
  await db.runs.append({ type: 'list.start', run: 'r1', cat: 'cat-a', list: 'part', generation: 1, mode: 'scrape', sites: 2 });
  await db.sites.append(who('run'), site(run[0]));
  await db.runs.append({ type: 'run.start', run: 'live1', pid: process.ppid, argv: ['--parallel-files'], options: { concurrency: 4, budgetMs: 60_000 }, node: process.version });
  const listId = await db.lists.ensure('cat-a', 'run');
  await db.prisma.$executeRaw`INSERT INTO list_locks (list_id, run_id, pid, hostname, acquired_at) VALUES (${listId}, ${'live1'}, ${process.ppid}, ${os.hostname()}, ${Date.now()})`;
  await db.sites.append({ cat: 'gone', list: 'old', generation: 1, run: 'r1' }, site('https://x.com/'));
  return { db, dir, inDir };
}

test('status: parseArgs', () => {
  assert.deepEqual(parseArgs([]), { all: false, json: false, help: false });
  assert.deepEqual(parseArgs(['--all', '--json', '--category=a, b']), { all: true, json: true, help: false, categories: ['a', 'b'] });
  assert.match(parseArgs(['--nope']) as string, /unknown option --nope/);
  assert.match(parseArgs(['--category=']) as string, /needs a name/);
});

test('status: every list gets its state, sites and left; categories roll up', async () => {
  const { db, dir, inDir } = await seeded();
  try {
    const r = await buildReport(db, inDir, dir);
    const row = (id: string) => r.lists.find((l) => l.id === id)!;
    assert.deepEqual([row('cat-a/done').state, row('cat-a/done').stored, row('cat-a/done').left, row('cat-a/done').grew], ['done', 2, 0, false]);
    assert.equal(row('cat-a/done').emails, 7, 'a finished list shows its unique emails');
    assert.equal(row('cat-a/done').emailsApprox, false);
    assert.equal(row('cat-a/done').failed, 1);
    assert.deepEqual([row('cat-a/grown').state, row('cat-a/grown').grew, row('cat-a/grown').left], ['done', true, 1]);
    assert.deepEqual([row('cat-a/part').state, row('cat-a/part').stored, row('cat-a/part').left], ['interrupted', 1, 1]);
    assert.deepEqual([row('cat-a/run').state, row('cat-a/run').left, row('cat-a/run').pid], ['running', 2, process.ppid]);
    assert.deepEqual([row('cat-a/new').state, row('cat-a/new').stored, row('cat-a/new').left], ['not-started', 0, 1]);
    assert.equal(row('cat-b/other').state, 'not-started');
    const a = r.categories.find((c) => c.cat === 'cat-a')!;
    assert.deepEqual([a.state, a.lists, a.listsDone, a.total, a.stored, a.left], ['running', 5, 1, 10, 5, 5]);
    assert.equal(r.categories.find((c) => c.cat === 'cat-b')!.state, 'not started');
    assert.deepEqual(r.orphans, [{ id: 'gone/old', state: 'stored', stored: 1 }]);
    assert.equal(r.active.length, 1);
    assert.deepEqual([r.active[0].run, r.active[0].pid, r.active[0].lists, r.active[0].left], ['live1', process.ppid, 1, 2]);
    assert.match(r.active[0].options, /4 sites at once, 1 min\/site, parallel files/);
    assert.equal(r.failures.unreachable, 2, 'failure reasons of the finished lists');
    assert.equal(r.retry.failed, 1);
  } finally {
    await db.close();
  }
});

test('status: a run that died without run.end is not shown as running', async () => {
  const { db, dir, inDir } = await seeded();
  try {
    await db.runs.append({ type: 'run.start', run: 'dead', pid: 2_000_000_000, argv: [], options: {}, node: process.version });
    const r = await buildReport(db, inDir, dir);
    assert.deepEqual(r.active.map((a) => a.run), ['live1']);
  } finally {
    await db.close();
  }
});

test('status: main prints the report, --category narrows it, --json parses, bad input is refused', async () => {
  const { db, dir, inDir } = await seeded();
  await db.close();
  const text = async (args: string[]) => { const out: string[] = []; const code = await main(args, dir, (s) => out.push(s), inDir); return { code, out: out.join('\n') }; };
  const all = await text([]);
  assert.equal(all.code, 0);
  assert.match(all.out, /Files\s+: 6 lists \| 1 done \| 1 running \| 1 interrupted \| 0 partial \| 2 not started \| 1 grown/);
  assert.match(all.out, /Lists not finished \(5\)/);
  assert.match(all.out, /Left\s+: 5 files \(1 running, 1 interrupted, 2 not started, 1 grown\) \| 6 sites/);
  assert.doesNotMatch(all.out, /^\s+cat-a\/done\s/m, 'finished lists are hidden by default');
  assert.match((await text(['--all'])).out, /^\s+cat-a\/done\s+done\s/m);
  const one = await text(['--category=cat-b']);
  assert.match(one.out, /Files\s+: 1 lists/);
  assert.doesNotMatch(one.out, /cat-a/);
  const json = JSON.parse((await text(['--json'])).out);
  assert.equal(json.lists.length, 6);
  assert.equal((await text(['--category=nope'])).code, 2);
  assert.equal((await text(['--wat'])).code, 2);
  const before = fs.statSync(path.join(dir, 'db', 'scraper.db')).mtimeMs;
  await text([]);
  assert.equal(fs.statSync(path.join(dir, 'db', 'scraper.db')).mtimeMs, before, 'read-only: the database file is untouched');
});
