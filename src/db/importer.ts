import fs from 'node:fs';
import { siteRowFields, type LegacySiteRow } from './legacy/sites.js';
import { runEventFields, scanRunEvents, type LegacyRunEvent } from './legacy/runs.js';
import { LegacyPages } from './legacy/pages.js';
import { scanLinesAsync } from './legacy/jsonl.js';
import { log } from '../logger.js';
import type { DbFiles } from '../paths.js';
import type { Prisma } from './client.js';
import { ListDirectory } from './lists.js';
import type { Db } from './open.js';
import { resolveListIds, upsertPages, type PageRow } from './page-writer.js';
import { RunsRepo } from './runs-repo.js';

/**
 * Imports the old JSON-lines files (results/db/run-history.jsonl, sites.jsonl, pages.jsonl) into the SQLite
 * database. Safe to run again: each file's progress is kept in `import_sources`, a rerun carries on from there (or
 * picks up only what was appended since), and every write is an upsert, so nothing is duplicated. The old files
 * are only read. Run it with no scrape in progress.
 */
export interface ImportReport {
  history: { events: number; skipped: boolean };
  sites: { rows: number; drops: number; skipped: boolean };
  pages: { lines: number; imported: number; superseded: number; damaged: number; skipped: boolean };
  ms: number;
}

export interface ImportOptions {
  only?: ('history' | 'sites' | 'pages')[];
  progress?: (message: string) => void;
}

const PAGE_BATCH = 20_000; // pages per transaction (and checkpoint)
const SITE_CHECKPOINT = 500;

interface Ledger { offset: number; rows: number; finished: boolean; size: number }

async function readLedger(prisma: Prisma, path: string): Promise<Ledger | undefined> {
  const r = await prisma.importSource.findUnique({ where: { path } });
  return r ? { offset: Number(r.offset), rows: r.rows, finished: !!r.finishedAt, size: Number(r.size) } : undefined;
}

async function writeLedger(db: Pick<Prisma, 'importSource'>, path: string, file: string, offset: number, rows: number, finished: boolean): Promise<void> {
  const st = fs.statSync(file);
  const data = { size: BigInt(st.size), mtimeMs: BigInt(Math.trunc(st.mtimeMs)), offset: BigInt(offset), rows, finishedAt: finished ? new Date() : null };
  await db.importSource.upsert({ where: { path }, update: data, create: { path, ...data } });
}

export async function importJsonl(db: Db, files: DbFiles, opts: ImportOptions = {}): Promise<ImportReport> {
  const t0 = Date.now();
  const say = (m: string) => { log.info(m); opts.progress?.(m); };
  const want = (k: 'history' | 'sites' | 'pages') => !opts.only || opts.only.includes(k);
  const report: ImportReport = {
    history: { events: 0, skipped: true }, sites: { rows: 0, drops: 0, skipped: true },
    pages: { lines: 0, imported: 0, superseded: 0, damaged: 0, skipped: true }, ms: 0,
  };
  const prisma = db.prisma;
  await prisma.$queryRawUnsafe('PRAGMA synchronous = OFF'); // an import that is cut off is simply run again
  try {
    if (want('history') && fs.existsSync(files.runs)) report.history = await importHistory(db, files, say);
    if (want('sites') && fs.existsSync(files.sites)) report.sites = await importSites(db, files, say);
    if (want('pages') && fs.existsSync(files.pages)) report.pages = await importPages(db, files, say);
  } finally {
    await prisma.$queryRawUnsafe('PRAGMA synchronous = NORMAL');
  }
  say('analysing the database');
  await prisma.$queryRawUnsafe('ANALYZE');
  await prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)');
  report.ms = Date.now() - t0;
  return report;
}

// ---- run history --------------------------------------------------------------------------------------------

async function importHistory(db: Db, files: DbFiles, say: (m: string) => void): Promise<ImportReport['history']> {
  const name = 'run-history.jsonl';
  const prev = await readLedger(db.prisma, name);
  const size = fs.statSync(files.runs).size;
  if (prev?.finished && prev.offset >= size) { say(`${name}: already imported`); return { events: 0, skipped: true }; }
  const events: LegacyRunEvent[] = [];
  const end = scanRunEvents(files.runs, (ev) => {
    const ev2 = runEventFields(ev as Record<string, unknown>) as LegacyRunEvent;
    const at = typeof ev2.at === 'number' ? ev2.at : Date.parse(String(ev2.ts ?? ''));
    if (!Number.isFinite(at) || typeof ev2.run !== 'string') return;
    if (/^list\./.test(ev2.type) && (typeof ev2.cat !== 'string' || typeof ev2.list !== 'string')) return;
    events.push({ ...ev2, at });
  }, prev?.offset ?? 0);
  say(`${name}: importing ${events.length} events`);
  // One transaction for all of it: the history is small, and a replay of half of it would double the list runs.
  await db.prisma.$transaction(async (tx) => {
    const t = tx as unknown as Prisma;
    const runs = new RunsRepo(t, new ListDirectory(t));
    for (const ev of events) await runs.append(ev);
    await writeLedger(tx, name, files.runs, end, (prev?.rows ?? 0) + events.length, true);
  }, { timeout: 15 * 60_000, maxWait: 60_000 });
  return { events: events.length, skipped: false };
}

// ---- site results -------------------------------------------------------------------------------------------

async function importSites(db: Db, files: DbFiles, say: (m: string) => void): Promise<ImportReport['sites']> {
  const name = 'sites.jsonl';
  const prev = await readLedger(db.prisma, name);
  const size = fs.statSync(files.sites).size;
  if (prev?.finished && prev.offset >= size) { say(`${name}: already imported`); return { rows: 0, drops: 0, skipped: true }; }
  let rows = 0, drops = 0, sinceCheckpoint = 0;
  let lastNext = prev?.offset ?? 0;
  const from = prev?.offset ?? 0;
  say(`${name}: importing ${((size - from) / 2 ** 20).toFixed(0)} MB of site results${from ? ` (resuming at ${(from / 2 ** 20).toFixed(0)} MB)` : ''}`);
  const end = await scanLinesAsync(files.sites, from, async (data, s, e, _off, next) => {
    lastNext = next;
    if (data[e - 1] !== 0x7d) return; // cut off by a crash
    let row: LegacySiteRow;
    try {
      row = siteRowFields(JSON.parse(data.toString('utf8', s, e))) as unknown as LegacySiteRow;
    } catch { return; }
    if (typeof row.cat !== 'string' || typeof row.list !== 'string' || typeof row.site !== 'string' || typeof row.generation !== 'number') return;
    const who = { cat: row.cat, list: row.list, generation: row.generation, run: row.run ?? 'legacy' };
    if (row.type === 'drop') { await db.sites.drop(who, row.site); drops++; }
    else if (row.result) await db.sites.append(who, { ...row.result, site: row.result.site ?? row.site }, row.writtenAt ?? Date.now());
    else return;
    rows++;
    if (++sinceCheckpoint >= SITE_CHECKPOINT) {
      sinceCheckpoint = 0;
      await writeLedger(db.prisma, name, files.sites, lastNext, (prev?.rows ?? 0) + rows, false);
      if (rows % 5000 < SITE_CHECKPOINT) say(`${name}: ${rows} rows`);
    }
  });
  await writeLedger(db.prisma, name, files.sites, end, (prev?.rows ?? 0) + rows, true);
  say(`${name}: ${rows} rows imported (${drops} drops)`);
  return { rows, drops, skipped: false };
}

// ---- pages --------------------------------------------------------------------------------------------------

async function importPages(db: Db, files: DbFiles, say: (m: string) => void): Promise<ImportReport['pages']> {
  const name = 'pages.jsonl';
  const prev = await readLedger(db.prisma, name);
  const size = fs.statSync(files.pages).size;
  if (prev?.finished && prev.offset >= size) { say(`${name}: already imported`); return { lines: 0, imported: 0, superseded: 0, damaged: 0, skipped: true }; }
  const legacy = new LegacyPages({ data: files.pages, index: files.pagesIndex });
  const tally = { lines: 0, superseded: 0, damaged: 0 };
  let imported = 0;
  let batch: PageRow[] = [];
  let lastNext = prev?.offset ?? 0;
  const from = prev?.offset ?? 0;
  const t0 = Date.now();
  say(`${name}: importing the ${legacy.count} live pages of ${(size / 2 ** 30).toFixed(1)} GB${from ? ` (resuming at ${(from / 2 ** 30).toFixed(2)} GB)` : ''}`);
  const flush = async (offset: number, finished: boolean) => {
    const rows = batch;
    batch = [];
    const listIds = await resolveListIds(db.lists, rows);
    await db.prisma.$transaction(async (tx) => {
      await upsertPages(tx, listIds, rows);
      await writeLedger(tx, name, files.pages, offset, (prev?.rows ?? 0) + imported + rows.length, finished);
    }, { timeout: 10 * 60_000, maxWait: 60_000 });
    imported += rows.length;
    const done = (offset / size) * 100;
    const secs = (Date.now() - t0) / 1000;
    say(`${name}: ${imported} pages, ${done.toFixed(1)}% of the file, ${(imported / Math.max(secs, 1)).toFixed(0)} pages/s`);
  };
  try {
    const end = await legacy.scanLive(from, (p) => {
      batch.push({ mode: p.mode, key: p.key, at: p.at, gone: p.gone, rec: p.rec, who: { cat: p.cat, list: p.list, run: p.run ?? 'legacy', site: p.site } });
    }, tally, async (next) => {
      lastNext = next;
      if (batch.length >= PAGE_BATCH) await flush(lastNext, false);
    });
    await flush(end, true);
  } finally {
    legacy.close();
  }
  say(`${name}: ${imported} pages imported (${tally.superseded} older copies and ${tally.damaged} damaged lines left out)`);
  return { ...tally, imported, skipped: false };
}
