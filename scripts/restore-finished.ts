/**
 * Puts lists back to "finished" when a --retry-* / --new-only run was stopped (Ctrl+C, network outage, closed
 * terminal) on a list that had finished before. Such a run used to leave the list "interrupted", so the next plain
 * `npm run scrape` resumed every one of those lists. A list counts when its latest start is unfinished although it
 * finished earlier in the same generation; the unfinished starts after that finish are removed, so the list is
 * finished again, exactly as it was before the retry. A list whose first scrape never finished is not touched.
 *
 *   npx tsx scripts/restore-finished.ts                       # dry run: which lists would be restored
 *   npx tsx scripts/restore-finished.ts --write               # back up the database, then restore them
 *   npx tsx scripts/restore-finished.ts --category=a,b        # only these categories (folders under websites/)
 *
 * What the stopped runs stored stays: sites they finished keep their new rows (a re-crawl never loses emails). A
 * failed site a stopped retry had dropped (to be crawled again) simply has no stored row, so the same `--retry-*`
 * command on that list, or `--new-only`, crawls it. Nothing is scraped here; --write is refused while a scrape runs
 * and first copies the database (VACUUM INTO, like db:move-results) unless --no-backup is given.
 */
import { pathToFileURL } from 'node:url';
import { Db } from '../src/db/open.js';
import { runId } from '../src/logger.js';
import { OUT_DIR } from '../src/paths.js';
import { backup } from './move-results.js';

const HELP = `Puts lists back to finished after a stopped --retry-* / --new-only run left them interrupted.

  --write            back up the database, then restore them; without it nothing is written
  --no-backup        with --write: skip the backup copy
  --category=a,b     only lists of these categories`;

export async function main(argv: string[], dirs: { outDir?: string } = {}, say: (s: string) => void = console.log): Promise<number> {
  let write = false, doBackup = true;
  let categories: Set<string> | null = null;
  for (const a of argv) {
    if (a === '--write') write = true;
    else if (a === '--no-backup') doBackup = false;
    else if (a.startsWith('--category=')) categories = new Set(a.slice('--category='.length).split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--help' || a === '-h') { say(HELP); return 0; }
    else { say(`unknown option ${a}\n\n${HELP}`); return 2; }
  }
  const db = await Db.open(dirs.outDir ?? OUT_DIR, { readOnly: !write });
  try {
    const all = (await db.runs.stoppedAfterFinish()).filter((l) => !categories || categories.has(l.cat));
    const stillInterrupted = (await db.runs.interruptedLists()).filter((l) => (!categories || categories.has(l.cat)) && !all.some((a) => a.cat === l.cat && a.list === l.list));
    say(`${all.length} list(s) finished before and left interrupted by a stopped retry / --new-only run`);
    for (const l of all) say(`  ${l.cat}/${l.list}: finished ${new Date(l.finishedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${l.unfinished} unfinished start(s) since`);
    if (stillInterrupted.length) say(`${stillInterrupted.length} other interrupted list(s) never finished a scrape and stay as they are: ${stillInterrupted.map((l) => `${l.cat}/${l.list}`).join(', ')}`);
    if (!all.length) return 0;
    if (!write) { say('dry run: nothing written. Add --write to back up the database and restore them.'); return 0; }
    const busy = await db.liveLocks();
    if (busy.length) { say(`refused: a scrape is running (${busy.map((b) => `${b.list}, pid ${b.pid}`).join('; ')}). Run this when it has finished.`); return 1; }
    if (doBackup) {
      say('backing up the database (VACUUM INTO; this can take a few minutes)…');
      say(`backup: ${await backup(db)}`);
    }
    const at = Date.now();
    await db.runs.append({ type: 'run.start', run: runId, at, pid: process.pid, argv: ['restore-finished', '--write'], node: process.version });
    let removed = 0;
    for (const l of all) removed += await db.runs.restoreFinished(l.cat, l.list, l.generation);
    await db.runs.append({ type: 'run.end', run: runId, at: Date.now(), durationMs: Date.now() - at, failedFiles: 0 });
    say(`restored ${all.length} list(s) to finished (${removed} unfinished start(s) removed). A plain scrape now only does lists without an output; retry a list or category with --retry-failed (and the other --retry-* flags).`);
    return 0;
  } finally {
    await db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
