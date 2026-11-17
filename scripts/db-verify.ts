/**
 * Checks that the SQLite database (results/db/scraper.db) holds everything the old JSON-lines files hold:
 * every site result of every list and generation, every live page (same time, same record), and the list history.
 * Read-only. Exits 1 on any difference and prints examples.
 *
 *   npm run db:verify                       everything (the pages take a while: 8 GB)
 *   npm run db:verify -- --every=50         only every 50th page
 *   npm run db:verify -- --skip=pages
 */
import fs from 'node:fs';
import type { SiteResult } from '../src/crawler.js';
import { Db } from '../src/db/open.js';
import { LegacyPages } from '../src/db/legacy/pages.js';
import { runEventFields, scanRunEvents } from '../src/db/legacy/runs.js';
import { scanSiteRows } from '../src/db/legacy/sites.js';
import { dbFiles, OUT_DIR } from '../src/paths.js';

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const every = Math.max(1, Number(arg('every') ?? 1));
const skip = new Set((arg('skip') ?? '').split(',').filter(Boolean));
const files = dbFiles(OUT_DIR);
const db = await Db.open(OUT_DIR, { readOnly: true });
let bad = 0;
const fail = (msg: string) => { bad++; if (bad <= 40) console.log(`  MISMATCH ${msg}`); };
const ok = (msg: string) => console.log(`  ok  ${msg}`);

/** A value as canonical JSON (sorted keys, no undefined), to compare records whatever their key order. */
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).filter(([, y]) => y !== undefined).sort(([a], [b]) => a.localeCompare(b))) : x));
}

// ---- site results: every list, every generation ----
if (!skip.has('sites') && fs.existsSync(files.sites)) {
  console.log('site results');
  const old = new Map<string, Map<string, SiteResult>>(); // `cat\0list\0generation` -> site -> result
  scanSiteRows(files.sites, (row) => {
    const key = `${row.cat}\0${row.list}\0${row.generation}`;
    let m = old.get(key);
    if (!m) old.set(key, (m = new Map()));
    if (row.type === 'drop') m.delete(row.site);
    else if (row.result) m.set(row.site, { ...row.result, site: row.result.site ?? row.site });
  });
  let sites = 0;
  for (const [key, expected] of old) {
    const [cat, list, gen] = key.split('\0');
    if (!expected.size) continue;
    const got = await db.sites.loadList(cat, list, Number(gen));
    sites += expected.size;
    if (got.size !== expected.size) fail(`${cat}/${list} generation ${gen}: ${got.size} sites stored, ${expected.size} expected`);
    for (const [site, r] of expected) {
      const g = got.get(site);
      if (!g) { fail(`${cat}/${list} generation ${gen}: ${site} is missing`); continue; }
      if (canon(g) !== canon(r)) fail(`${cat}/${list} generation ${gen}: ${site} differs\n      old: ${canon(r).slice(0, 300)}\n      new: ${canon(g).slice(0, 300)}`);
    }
  }
  ok(`${old.size} list generations, ${sites} site results compared`);
}

// ---- run history: lists that are interrupted ----
if (!skip.has('history') && fs.existsSync(files.runs)) {
  console.log('run history');
  const state = new Map<string, boolean>(); // list -> latest event was a start
  let starts = 0, runStarts = 0;
  scanRunEvents(files.runs, (ev) => {
    const e = runEventFields(ev as Record<string, unknown>);
    if (e.type === 'run.start') runStarts++;
    if ((e.type === 'list.start' || e.type === 'list.end') && typeof e.cat === 'string' && typeof e.list === 'string') {
      state.set(`${e.cat}/${e.list}`, e.type === 'list.start');
      if (e.type === 'list.start') starts++;
    }
  });
  const expected = new Set([...state].filter(([, open]) => open).map(([k]) => k));
  const got = new Set((await db.runs.interruptedLists()).map((l) => `${l.cat}/${l.list}`));
  for (const k of expected) if (!got.has(k)) fail(`${k} is interrupted in the old history but not in the database`);
  for (const k of got) if (!expected.has(k)) fail(`${k} is interrupted in the database but not in the old history`);
  const listRuns = await db.prisma.listRun.count({ where: { mode: { not: 'summary' } } });
  const runs = await db.prisma.run.count({ where: { pid: { not: null } } });
  if (runs < runStarts) fail(`${runs} runs with a start stored, ${runStarts} in the old history`);
  ok(`${expected.size} interrupted list(s) agree; ${runs} runs, ${listRuns} list runs stored (${starts} list starts in the old file)`);
}

// ---- pages ----
if (!skip.has('pages') && fs.existsSync(files.pages)) {
  console.log('pages');
  const legacy = new LegacyPages({ data: files.pages, index: files.pagesIndex });
  let n = 0, checked = 0, batch: { mode: 'http' | 'browser'; key: string; at: number; gone: boolean; rec?: unknown }[] = [];
  const t0 = Date.now();
  const check = async () => {
    const part = batch;
    batch = [];
    await Promise.all(part.map(async (p) => {
      const at = await db.pages.has(p.mode, p.key);
      if (at === undefined) return fail(`${p.mode} ${p.key} is missing`);
      if (at !== p.at) return fail(`${p.mode} ${p.key}: time ${at}, expected ${p.at}`);
      const rec = await db.pages.getRecord(p.mode, p.key);
      if (p.gone) { if (rec) fail(`${p.mode} ${p.key} should be a 404 but has a record`); return; }
      if (!rec || canon(rec) !== canon(p.rec)) fail(`${p.mode} ${p.key} differs\n      old: ${canon(p.rec).slice(0, 300)}\n      new: ${canon(rec).slice(0, 300)}`);
    }));
    checked += part.length;
    if (checked % 200_000 < 2000) console.log(`  ${checked} pages checked (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  };
  await legacy.scanLive(0, async (p) => {
    if (n++ % every) return;
    batch.push({ mode: p.mode, key: p.key, at: p.at, gone: p.gone, rec: p.rec });
    if (batch.length >= 2000) await check();
  });
  await check();
  const [count] = await db.prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM pages`;
  if (Number(count.n) !== n) fail(`${count.n} pages stored, ${n} live pages in the old file`); // (the old index header's own count is only refreshed at checkpoints, so it is not used)
  ok(`${checked} of ${n} pages compared${every > 1 ? ` (every ${every}th)` : ''}; ${count.n} stored, ${n} live in the old file`);
  legacy.close();
}

await db.close();
console.log(bad ? `\n${bad} mismatch(es)` : '\nverified: the database matches the old files');
process.exit(bad ? 1 : 0);
