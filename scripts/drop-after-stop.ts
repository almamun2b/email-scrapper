/**
 * Finds the site results that were stored after a run was stopped with Ctrl+C (or SIGTERM), and drops them so the
 * next scrape does those sites again. Before the fix in src/stop.ts a site still crawling at Ctrl+C kept running
 * while the run shut down (and lost its headless browser), and if it finished in those seconds it was stored as a
 * normal finished site: often with fewer emails or none, and never picked again by a resume or --retry-failed.
 *
 *   npx tsx scripts/drop-after-stop.ts           # dry run: the rows stored after each logged Ctrl+C
 *   npx tsx scripts/drop-after-stop.ts --write   # back up the database, then drop them
 *
 * The stop times come from the "SIGINT received" / "SIGTERM received" lines in logs/scraper-<date>.log (run id and
 * time). A row counts when that run wrote it at or after its stop and it is still in the list's current generation
 * (a later run that stored the site again replaced it, and it is no longer this run's). Pages are not touched, so the
 * redo reuses them. After --write the script prints the command that scrapes the dropped sites again: a plain
 * scrape for a list that is still interrupted, --new-only for one finished since.
 *
 * --write is refused while a scrape is running, and first copies the database (VACUUM INTO, like db:move-results)
 * unless --no-backup is given. The drop is recorded as its own run in the history.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Db } from '../src/db/open.js';
import { LOG_DIR, runId } from '../src/logger.js';
import { fileLayout, findInputs, groupOf, IN_DIR, OUT_DIR, ROOT } from '../src/paths.js';
import { backup } from './move-results.js';

export interface Stop {
  run: string;
  at: number; // ms
  signal: string;
}

/** Every logged stop signal, oldest first. */
export function readStops(logDir = LOG_DIR): Stop[] {
  if (!fs.existsSync(logDir)) return [];
  const stops: Stop[] = [];
  for (const f of fs.readdirSync(logDir).filter((n) => /^scraper-.*\.log$/.test(n)).sort()) {
    for (const line of fs.readFileSync(path.join(logDir, f), 'utf8').split('\n')) {
      if (!line.includes(' received, shutting down')) continue;
      try {
        const j = JSON.parse(line) as { runId?: string; time?: string; signal?: string };
        const at = Date.parse(j.time ?? '');
        if (j.runId && Number.isFinite(at)) stops.push({ run: j.runId, at, signal: j.signal ?? 'signal' });
      } catch { /* not a JSON line */ }
    }
  }
  return stops.sort((a, b) => a.at - b.at);
}

export interface Suspect {
  cat: string;
  list: string;
  generation: number;
  site: string;
  run: string;
  writtenAt: number;
  afterMs: number; // how long after the stop it was written
  emails: number;
  pages: number;
  error: string | null;
}

/** The current rows each stopped run wrote at or after its stop. */
export async function findSuspects(db: Db, stops: Stop[]): Promise<Suspect[]> {
  const out: Suspect[] = [];
  const generations = new Map<string, number>();
  for (const s of stops) {
    const rows = await db.prisma.siteResult.findMany({
      where: { run: s.run, writtenAt: { gte: new Date(s.at) } },
      orderBy: { id: 'asc' },
      include: { list: { include: { category: true } } },
    });
    for (const r of rows) {
      const cat = r.list.category.name, list = r.list.name, key = `${cat}/${list}`;
      if (!generations.has(key)) generations.set(key, await db.generation(cat, list));
      if (r.generation !== generations.get(key)) continue; // an old generation: ignored by every run anyway
      const at = r.writtenAt.getTime();
      out.push({ cat, list, generation: r.generation, site: r.site, run: r.run, writtenAt: at, afterMs: at - s.at, emails: r.emailCount, pages: r.pages, error: r.error });
    }
  }
  return out;
}

const HELP = `Drops the site results stored after a Ctrl+C (from the stop times in logs/), so the next scrape does those sites again.

  --write      back up the database, then drop them; without it nothing is written
  --no-backup  with --write: skip the backup copy`;

export async function main(argv: string[], dirs: { logDir?: string; outDir?: string; inDir?: string } = {}, say: (s: string) => void = console.log): Promise<number> {
  let write = false, doBackup = true;
  for (const a of argv) {
    if (a === '--write') write = true;
    else if (a === '--no-backup') doBackup = false;
    else if (a === '--help' || a === '-h') { say(HELP); return 0; }
    else { say(`unknown option ${a}\n\n${HELP}`); return 2; }
  }
  const stops = readStops(dirs.logDir ?? LOG_DIR);
  const outDir = dirs.outDir ?? OUT_DIR, inDir = dirs.inDir ?? IN_DIR;
  const db = await Db.open(outDir, { readOnly: !write });
  try {
    const suspects = await findSuspects(db, stops);
    say(`${stops.length} logged stop(s); ${suspects.length} site result(s) stored after one`);
    const byList = new Map<string, Suspect[]>();
    for (const s of suspects) byList.set(`${s.cat}/${s.list}`, [...(byList.get(`${s.cat}/${s.list}`) ?? []), s]);
    for (const [key, rows] of byList) {
      say(`  ${key} (generation ${rows[0].generation}):`);
      for (const r of rows) say(`    ${r.site} — ${r.emails} emails, ${r.pages} pages${r.error ? `, ${r.error}` : ''} (run ${r.run}, ${(r.afterMs / 1000).toFixed(1)} s after the stop)`);
    }
    if (!suspects.length) return 0;
    if (!write) { say('dry run: nothing written. Add --write to back up the database and drop them.'); return 0; }
    const busy = await db.liveLocks();
    if (busy.length) { say(`refused: a scrape is running (${busy.map((b) => `${b.list}, pid ${b.pid}`).join('; ')}). Run this when it has finished.`); return 1; }
    if (doBackup) {
      say('backing up the database (VACUUM INTO; this can take a few minutes)…');
      say(`backup: ${await backup(db)}`);
    }
    const at = Date.now();
    await db.runs.append({ type: 'run.start', run: runId, at, pid: process.pid, argv: ['drop-after-stop', '--write'], node: process.version });
    for (const s of suspects) await db.sites.drop({ cat: s.cat, list: s.list, generation: s.generation, run: runId }, s.site);
    await db.runs.append({ type: 'run.end', run: runId, at: Date.now(), durationMs: Date.now() - at, failedFiles: 0 });
    say(`dropped ${suspects.length} site result(s). Scrape them again with:`);
    const inputs = new Map(findInputs(inDir).map((f) => [fileLayout(groupOf(f, inDir, outDir), path.basename(f, path.extname(f)), outDir).id, f]));
    for (const [key, rows] of byList) {
      const file = inputs.get(fileLayout(rows[0].cat, rows[0].list, outDir).id);
      if (!file) { say(`  ${key}: its input list is gone from websites/; nothing to re-run`); continue; }
      const interrupted = !!(await db.runs.interrupted(rows[0].cat, rows[0].list));
      say(`  npm run scrape -- ${interrupted ? '' : '--new-only '}${path.relative(ROOT, file)}`);
    }
    return 0;
  } finally {
    await db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
