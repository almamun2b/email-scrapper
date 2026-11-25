/**
 * Moves stored site results from one category's lists to the lists that hold those sites now, after a category was
 * renamed or re-sorted (websites/<old>/*.csv split into websites/<new>/*.csv). The next plain scrape of a new list
 * then treats the moved sites as done and crawls only the rest, instead of scraping them all again.
 *
 *   npm run db:move-results -- --from=entertainments-au --to=theme-park-au           # dry run: what would move
 *   npm run db:move-results -- --from=entertainments-au --to=theme-park-au --write   # back up, then move
 *
 * - Sources: every list of the --from categories that has stored results (its newest generation). A site stored in
 *   several of them is merged (`mergeResults`: the first copy's emails, plus addresses only a later one has).
 * - Targets: every input list under websites/<to>/ (several --to allowed). A site matches by the same key as input
 *   dedupe (`siteKey`: host without www. + path), and is stored under the target's own URL for it, in the target
 *   list's current generation (1 for a new list). Sites the target already has a row for are left alone, and a target
 *   list that already has an output CSV is skipped: its next scrape opens a new generation and would ignore them.
 * - A source list whose input file is gone from websites/ and whose last scrape is unfinished gets a `list.end`
 *   event (status `moved`, with a summary saying where its results went), so runs stop reporting it as interrupted.
 *   The source rows themselves stay in the database (they are history; nothing is deleted).
 *
 * --write is refused while a scrape is running, and first copies the whole database to
 * results/db/scraper.backup-<time>.db (VACUUM INTO; needs free disk about the size of the database) unless
 * --no-backup is given. The move is recorded as its own run in the history (runs table).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SiteResult } from '../src/crawler.js';
import { mergeResults } from '../src/crawler.js';
import { Db } from '../src/db/open.js';
import { readSites, siteKey } from '../src/input.js';
import { runId } from '../src/logger.js';
import { categoryOf, fileLayout, findInputs, IN_DIR, OUT_DIR } from '../src/paths.js';

export interface MoveArgs {
  from: string[];
  to: string[];
  write: boolean;
  backup: boolean;
  help: boolean;
}

/** The command line, or an error message. */
export function parseArgs(argv: string[]): MoveArgs | string {
  const a: MoveArgs = { from: [], to: [], write: false, backup: true, help: false };
  const names = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);
  for (const arg of argv) {
    const m = /^--(from|to)=(.*)$/.exec(arg);
    if (m) a[m[1] as 'from' | 'to'].push(...names(m[2]));
    else if (arg === '--write') a.write = true;
    else if (arg === '--no-backup') a.backup = false;
    else if (arg === '--help' || arg === '-h') a.help = true;
    else return `unknown option ${arg}`;
  }
  if (a.help) return a;
  if (!a.from.length || !a.to.length) return 'give --from=<category> and --to=<category>';
  const both = a.from.filter((c) => a.to.includes(c));
  if (both.length) return `a category can't be both --from and --to: ${both.join(', ')}`;
  return a;
}

const HELP = `Moves stored site results of one category's lists to the lists that hold those sites now (after a re-sort).

  --from=<category>[,...]  where the stored results are (e.g. a retired category)
  --to=<category>[,...]    the folder(s) under websites/ whose lists should get them
  --write                  back up the database, then move; without it nothing is written
  --no-backup              with --write: skip the backup copy

Matching is by host (without www.) + path, as input dedupe does. Target lists that already have an output CSV are
skipped. Source rows stay in the database; a source list whose input is gone is closed (status "moved").`;

export interface Planned {
  cat: string;
  list: string;
  file: string;
  generation: number;
  seeds: { site: string; result: SiteResult; from: string[] }[];
  already: number; // matching sites the target already has
  skipped?: string; // why the whole list is left alone
}

export interface Plan {
  sources: { cat: string; list: string; sites: number; inputGone: boolean; interrupted: boolean }[];
  targets: Planned[];
  unmatched: string[]; // stored sites no target list holds
  distinct: number; // distinct sites (by siteKey) across the sources
}

/** What would move. Reads only. */
export async function planMove(db: Db, a: Pick<MoveArgs, 'from' | 'to'>, inDir = IN_DIR, outDir = OUT_DIR): Promise<Plan> {
  const byKey = new Map<string, { result: SiteResult; from: string[] }>();
  const sources: Plan['sources'] = [];
  for (const s of (await db.sites.listSummaries()).filter((x) => a.from.includes(x.cat))) {
    const rows = await db.sites.loadList(s.cat, s.list, s.generation);
    for (const [site, r] of rows) {
      let k: string;
      try { k = siteKey(site); } catch { continue; }
      const seen = byKey.get(k);
      if (seen) { seen.result = mergeResults(seen.result, r); seen.from.push(`${s.cat}/${s.list}`); }
      else byKey.set(k, { result: r, from: [`${s.cat}/${s.list}`] });
    }
    sources.push({ cat: s.cat, list: s.list, sites: rows.size, inputGone: !fs.existsSync(path.join(inDir, s.cat, `${s.list}.csv`)), interrupted: !!(await db.runs.interrupted(s.cat, s.list)) });
  }
  const used = new Set<string>();
  const targets: Planned[] = [];
  for (const file of findInputs(inDir).filter((f) => a.to.includes(categoryOf(f, inDir, outDir) ?? ''))) {
    const cat = categoryOf(file, inDir, outDir)!;
    const list = path.basename(file, path.extname(file));
    const generation = Math.max(await db.generation(cat, list), 1);
    const t: Planned = { cat, list, file, generation, seeds: [], already: 0 };
    targets.push(t);
    const matching = readSites(file).sites.filter((site) => byKey.has(siteKey(site)));
    matching.forEach((site) => used.add(siteKey(site)));
    if (fs.existsSync(fileLayout(cat, list, outDir).outFile)) { t.skipped = 'already has an output CSV'; continue; }
    const have = await db.sites.loadList(cat, list, generation);
    for (const site of matching) {
      if (have.has(site)) { t.already++; continue; }
      const { result, from } = byKey.get(siteKey(site))!;
      t.seeds.push({ site, result: { ...result, site }, from });
    }
  }
  const unmatched = [...byKey].filter(([k]) => !used.has(k)).map(([, v]) => v.result.site).sort();
  return { sources, targets, unmatched, distinct: byKey.size };
}

/** Writes a planned move: the seeds into the target lists, and a list.end for each retired source list. */
export async function applyMove(db: Db, plan: Plan, a: Pick<MoveArgs, 'from' | 'to'>, run = runId): Promise<{ moved: number; closed: number }> {
  const at = Date.now();
  await db.runs.append({ type: 'run.start', run, at, pid: process.pid, argv: ['db:move-results', ...a.from.map((c) => `--from=${c}`), ...a.to.map((c) => `--to=${c}`), '--write'], node: process.version });
  let moved = 0;
  for (const t of plan.targets) {
    if (t.skipped || !t.seeds.length) continue;
    const release = await db.lockList(t.cat, t.list);
    try {
      for (const s of t.seeds) { await db.sites.append({ cat: t.cat, list: t.list, generation: t.generation, run }, s.result); moved++; }
    } finally {
      await release();
    }
  }
  let closed = 0;
  for (const s of plan.sources) {
    if (!s.inputGone || !s.interrupted) continue;
    const went = plan.targets.flatMap((t) => (t.seeds.some((x) => x.from.includes(`${s.cat}/${s.list}`)) ? [`${t.cat}/${t.list}`] : []));
    const text = `${s.cat}/${s.list}: input list removed; its ${s.sites} stored site results were moved by db:move-results (run ${run}) to ${went.length ? went.join(', ') : 'no list (no current list holds its sites)'}.`;
    await db.runs.append({ type: 'list.end', run, at: Date.now(), cat: s.cat, list: s.list, generation: await db.generation(s.cat, s.list), status: 'moved', mode: 'moved', durationMs: 0, text });
    closed++;
  }
  await db.runs.append({ type: 'run.end', run, at: Date.now(), durationMs: Date.now() - at, failedFiles: 0 });
  return { moved, closed };
}

/** A consistent copy of the database next to it (VACUUM INTO works while other connections read). */
export async function backup(db: Db, at = new Date()): Promise<string> {
  const stamp = at.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(path.dirname(db.files.sqlite), `scraper.backup-${stamp}.db`);
  if (fs.existsSync(file)) throw new Error(`${file} already exists`);
  await db.prisma.$executeRawUnsafe(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  fs.chmodSync(file, 0o600); // personal data, like the database itself
  return file;
}

const fmt = (n: number) => n.toLocaleString('en');

export async function main(argv: string[], dirs: { inDir?: string; outDir?: string } = {}, say: (s: string) => void = console.log): Promise<number> {
  const a = parseArgs(argv);
  if (typeof a === 'string') { say(`${a}\n\n${HELP}`); return 2; }
  if (a.help) { say(HELP); return 0; }
  const inDir = dirs.inDir ?? IN_DIR;
  const outDir = dirs.outDir ?? OUT_DIR;
  for (const c of a.to) if (!fs.existsSync(path.join(inDir, c))) { say(`no folder websites/${c}/`); return 2; }
  const db = await Db.open(outDir, { readOnly: !a.write });
  try {
    const plan = await planMove(db, a, inDir, outDir);
    if (!plan.sources.length) { say(`no stored results in ${a.from.join(', ')}: nothing to move.`); return 0; }
    const stored = plan.sources.reduce((n, s) => n + s.sites, 0);
    say(`sources: ${plan.sources.map((s) => `${s.cat}/${s.list} (${fmt(s.sites)} sites${s.interrupted ? ', unfinished' : ''}${s.inputGone ? ', input gone' : ''})`).join('; ')}`);
    say(`stored: ${fmt(stored)} site results, ${fmt(plan.distinct)} distinct sites`);
    let total = 0;
    for (const t of plan.targets) {
      if (t.skipped) { say(`  ${t.cat}/${t.list}: skipped (${t.skipped})`); continue; }
      total += t.seeds.length;
      say(`  ${t.cat}/${t.list}: ${t.seeds.length} site results to move${t.already ? `, ${t.already} already stored` : ''} (generation ${t.generation})`);
    }
    say(`to move: ${fmt(total)}; stored sites no list under ${a.to.join(', ')} holds: ${fmt(plan.unmatched.length)}${plan.unmatched.length ? ` (e.g. ${plan.unmatched.slice(0, 8).join(' ')})` : ''}`);
    const closing = plan.sources.filter((s) => s.inputGone && s.interrupted);
    if (closing.length) say(`source lists to close (input gone, last scrape unfinished): ${closing.map((s) => `${s.cat}/${s.list}`).join(', ')}`);
    if (!a.write) { say('dry run: nothing written. Add --write to back up the database and move.'); return 0; }
    const busy = await db.liveLocks();
    if (busy.length) { say(`refused: a scrape is running (${busy.map((b) => `${b.list}, pid ${b.pid}`).join('; ')}). Run this when it has finished.`); return 1; }
    if (!total && !closing.length) { say('nothing to write.'); return 0; }
    if (a.backup) {
      say('backing up the database (VACUUM INTO; this can take a few minutes)…');
      say(`backup: ${await backup(db)}`);
    }
    const r = await applyMove(db, plan, a);
    say(`moved ${fmt(r.moved)} site results; closed ${r.closed} source list(s). The next scrape of the target lists skips the moved sites.`);
    return 0;
  } finally {
    await db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
