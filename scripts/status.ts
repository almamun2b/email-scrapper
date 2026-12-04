/**
 * Progress report: how many lists, sites and categories are scraped, and how many are left. Read-only (the database
 * is opened read-only, nothing is written), so it is safe while a scrape is running.
 *
 *   npm run status                       # overall, per category, and the lists that are not finished
 *   npm run status -- --all              # every list, finished ones too
 *   npm run status -- --category=waste-au,tennis-au
 *   npm run status -- --json             # the same report as JSON
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Db } from '../src/db/open.js';
import type { ListStats } from '../src/db/sites-repo.js';
import { readSites } from '../src/input.js';
import { fileLayout, findInputs, groupOf, IN_DIR, OUT_DIR, ROOT } from '../src/paths.js';

export interface StatusArgs {
  categories?: string[];
  all: boolean;
  json: boolean;
  help: boolean;
}

/** The command line, or an error message. */
export function parseArgs(argv: string[]): StatusArgs | string {
  const a: StatusArgs = { all: false, json: false, help: false };
  for (const arg of argv) {
    const m = /^--category=(.*)$/.exec(arg);
    if (m) {
      a.categories = m[1].split(',').map((s) => s.trim()).filter(Boolean);
      if (!a.categories.length) return '--category needs a name, e.g. --category=waste-au';
    } else if (arg === '--all') a.all = true;
    else if (arg === '--json') a.json = true;
    else if (arg === '--help' || arg === '-h') a.help = true;
    else return `unknown option ${arg}`;
  }
  return a;
}

const HELP = `Progress of the scraping: lists (input files), sites and categories done and left. Read-only; fine to run during a scrape.

  --all              list every file, not only the unfinished ones
  --category=a,b     only these categories (folder names under websites/)
  --json             print the report as JSON

A list is done when its output CSV exists and its last scrape finished; running when a live scrape holds it; interrupted
when a scrape was cut off (the next plain run resumes it); not started when it has no output and no stored sites.
"Left" is the sites in the input list that have no stored result yet.`;

export type ListState = 'done' | 'running' | 'interrupted' | 'partial' | 'not-started';

export interface ListRow {
  id: string; // <category>/<list>
  cat: string;
  list: string;
  state: ListState;
  grew: boolean; // done, but the input has sites with no stored result (the list grew; --new-only)
  total: number;
  stored: number;
  left: number;
  withEmails: number;
  failed: number;
  emails: number;
  emailsApprox: boolean; // site-level count as stored, not the CSV's unique emails
  pid?: number;
  error?: string; // the input could not be read
}

export type CategoryState = 'done' | 'running' | 'in progress' | 'not started';

export interface CategoryRow {
  cat: string;
  state: CategoryState;
  lists: number;
  listsDone: number;
  total: number;
  stored: number;
  left: number;
  emails: number;
  emailsApprox: boolean;
}

export interface ActiveRun {
  run: string;
  pid: number;
  startedAt?: number;
  lists: number;
  left: number;
  options: string;
}

export interface Report {
  at: number;
  lists: ListRow[];
  categories: CategoryRow[];
  active: ActiveRun[];
  speed?: { sites: number; minutes: number; perMinute: number; etaMinutes?: number };
  retry: { failed: number; budgetQueued: number; capped: number; rateLimited: number };
  failures: Record<string, number>;
  staleLocks: { list: string; pid: number }[];
  orphans: { id: string; state: 'interrupted' | 'stored'; stored: number }[];
  dbBytes: number;
  lastRunEnd?: number;
}

/** The speed is measured over this many minutes (less for a run that started more recently). */
const SPEED_WINDOW_MIN = 60;
const fmt = (n: number) => n.toLocaleString('en');
const pct = (a: number, b: number) => (b ? `${Math.floor((a / b) * 100)}%` : '-');
const stamp = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
function dur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(m / 60);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}
const mb = (bytes: number) => (bytes >= 1_073_741_824 ? `${(bytes / 1_073_741_824).toFixed(1)} GB` : `${(bytes / 1_048_576).toFixed(0)} MB`);

function describeOptions(o: Record<string, unknown>, argv: string[]): string {
  const bits: string[] = [];
  if (typeof o.concurrency === 'number') bits.push(`${o.concurrency} sites at once`);
  if (typeof o.budgetMs === 'number') bits.push(`${Math.round(o.budgetMs / 60_000)} min/site`);
  if (typeof o.maxPages === 'number') bits.push(o.maxPages ? `max ${o.maxPages} pages` : 'no page cap');
  if (typeof o.maxDepth === 'number' && o.maxDepth) bits.push(`depth ${o.maxDepth}`);
  if (argv.includes('--parallel-files')) bits.push('parallel files');
  return bits.join(', ');
}

/** Builds the report from the database, websites/ and results/emails/. Reads only. */
export async function buildReport(db: Db, inDir: string, outDir: string, only?: string[]): Promise<Report> {
  const now = Date.now();
  const [stats, ends, interrupted, locks, stale] = await Promise.all([db.sites.currentStats(), db.runs.latestEnds(), db.runs.interruptedLists(), db.liveLocks(), db.staleLocks()]);
  const statOf = new Map<string, ListStats>(stats.map((s) => [`${s.cat}/${s.list}`, s]));
  const endOf = new Map(ends.map((e) => [`${e.cat}/${e.list}`, e]));
  const interruptedIds = new Set(interrupted.map((i) => `${i.cat}/${i.list}`));
  const lockOf = new Map(locks.map((l) => [l.list, l]));
  const wanted = (cat: string) => !only || only.includes(cat);

  const lists: ListRow[] = [];
  const known = new Set<string>();
  const failures: Record<string, number> = {};
  const retry = { failed: 0, budgetQueued: 0, capped: 0, rateLimited: 0 };
  for (const file of findInputs(inDir)) {
    const cat = groupOf(file, inDir, outDir);
    const list = path.basename(file, path.extname(file));
    if (!wanted(cat)) continue;
    const id = `${cat}/${list}`;
    known.add(id);
    let layoutOut: string;
    try {
      layoutOut = fileLayout(cat, list, outDir).outFile;
    } catch (err) {
      lists.push({ id, cat, list, state: 'not-started', grew: false, total: 0, stored: 0, left: 0, withEmails: 0, failed: 0, emails: 0, emailsApprox: false, error: (err as Error).message });
      continue;
    }
    let sites: string[] = [];
    let error: string | undefined;
    try {
      sites = readSites(file).sites;
    } catch (err) {
      error = (err as Error).message.split('\n')[0];
    }
    const st = statOf.get(id);
    const lock = lockOf.get(id);
    const hasOutput = fs.existsSync(layoutOut);
    const state: ListState = lock ? 'running' : hasOutput && !interruptedIds.has(id) ? 'done' : interruptedIds.has(id) ? 'interrupted' : st?.stored ? 'partial' : 'not-started';
    const total = sites.length;
    let stored = st?.stored ?? 0;
    if (stored && (state !== 'done' || stored < total)) {
      // The exact count: stored results that are still sites of the input (a list can be edited before it is scraped).
      const have = await db.sites.storedSites(cat, list);
      stored = sites.filter((s) => have.has(s)).length;
    }
    const end = endOf.get(id);
    const unique = state === 'done' ? end?.counts?.uniqueEmails : undefined;
    lists.push({
      id, cat, list, state, grew: state === 'done' && total > stored, total, stored: Math.min(stored, total), left: Math.max(0, total - stored),
      withEmails: st?.withEmails ?? 0, failed: st?.failed ?? 0, emails: unique ?? st?.emails ?? 0, emailsApprox: unique === undefined && !!st?.emails,
      ...(lock ? { pid: lock.pid } : {}), ...(error ? { error } : {}),
    });
    if (st) {
      retry.failed += st.failed; retry.budgetQueued += st.budgetQueued; retry.capped += st.capped; retry.rateLimited += st.rateLimited;
    }
    if (state === 'done') for (const [k, v] of Object.entries(end?.reasons ?? {})) failures[k] = (failures[k] ?? 0) + v;
  }

  const byCat = new Map<string, ListRow[]>();
  for (const r of lists) byCat.set(r.cat, [...(byCat.get(r.cat) ?? []), r]);
  const categories: CategoryRow[] = [...byCat].sort(([a], [b]) => a.localeCompare(b)).map(([cat, rows]) => {
    const done = rows.filter((r) => r.state === 'done' && !r.grew).length;
    const started = rows.some((r) => r.state !== 'not-started');
    const state: CategoryState = rows.some((r) => r.state === 'running') ? 'running' : done === rows.length ? 'done' : started ? 'in progress' : 'not started';
    return {
      cat, state, lists: rows.length, listsDone: done, total: sum(rows, 'total'), stored: sum(rows, 'stored'), left: sum(rows, 'left'),
      emails: sum(rows, 'emails'), emailsApprox: rows.some((r) => r.emailsApprox),
    };
  });

  const orphans: Report['orphans'] = [];
  for (const [id, st] of statOf) if (!known.has(id) && wanted(id.split('/')[0])) orphans.push({ id, state: interruptedIds.has(id) ? 'interrupted' : 'stored', stored: st.stored });
  for (const id of interruptedIds) if (!known.has(id) && !statOf.has(id) && wanted(id.split('/')[0])) orphans.push({ id, state: 'interrupted', stored: 0 });

  const mine = locks.filter((l) => wanted(l.list.split('/')[0])); // a --category report only counts its own lists
  const runIds = [...new Set(mine.map((l) => l.run))];
  const info = await db.runs.runInfo(runIds);
  const active: ActiveRun[] = runIds.map((run) => {
    const held = mine.filter((l) => l.run === run);
    const i = info.get(run);
    return {
      run, pid: held[0].pid, ...(i ? { startedAt: i.startedAt } : {}), lists: held.length,
      left: lists.filter((r) => r.state === 'running' && held.some((h) => h.list === r.id)).reduce((n, r) => n + r.left, 0),
      options: i ? describeOptions(i.options, i.argv) : '',
    };
  });

  let speed: Report['speed'];
  if (active.length && !only) { // the speed counts every list, so it is shown for the whole report only
    const started = Math.min(...active.map((a) => a.startedAt ?? now));
    const minutes = Math.max(1, Math.min(SPEED_WINDOW_MIN, (now - started) / 60_000));
    const sites = await db.sites.recentCount(now - minutes * 60_000);
    const perMinute = sites / minutes;
    const left = active.reduce((n, a) => n + a.left, 0);
    speed = { sites, minutes: Math.round(minutes), perMinute, ...(perMinute > 0 ? { etaMinutes: left / perMinute } : {}) };
  }

  let dbBytes = 0;
  for (const ext of ['', '-wal']) { try { dbBytes += fs.statSync(db.files.sqlite + ext).size; } catch { /* none */ } }
  const lastRunEnd = await db.runs.lastRunEnd();
  return { at: now, lists, categories, active, ...(speed ? { speed } : {}), retry, failures, staleLocks: stale, orphans, dbBytes, ...(lastRunEnd ? { lastRunEnd } : {}) };
}

function sum(rows: ListRow[], k: 'total' | 'stored' | 'left' | 'emails'): number {
  return rows.reduce((n, r) => n + r[k], 0);
}

/** A table: `left` columns are left-aligned (names, states), the others right-aligned (numbers). */
function table(head: string[], rows: string[][], left: number[] = [0]): string[] {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => '  ' + r.map((c, i) => (left.includes(i) ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ').trimEnd();
  return [line(head), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)];
}

export function formatReport(r: Report, opts: { all: boolean; scoped: boolean }): string[] {
  const out: string[] = [];
  const count = (s: ListState) => r.lists.filter((x) => x.state === s).length;
  const totalSites = sum(r.lists, 'total'), stored = sum(r.lists, 'stored'), left = sum(r.lists, 'left');
  const growing = r.lists.filter((x) => x.grew).length;
  const catCount = (s: CategoryState) => r.categories.filter((c) => c.state === s).length;
  const approx = r.lists.some((x) => x.emailsApprox);
  out.push(`Scrape status${opts.scoped ? ' (selected categories)' : ''}, ${stamp(r.at)}`, '');
  out.push(`Files      : ${fmt(r.lists.length)} lists | ${fmt(count('done') - growing)} done | ${fmt(count('running'))} running | ${fmt(count('interrupted'))} interrupted | ${fmt(count('partial'))} partial | ${fmt(count('not-started'))} not started${growing ? ` | ${fmt(growing)} grown` : ''}`);
  const leftFiles = r.lists.filter((x) => x.state !== 'done' || x.grew).length;
  out.push(`Left       : ${fmt(leftFiles)} files (${fmt(count('running'))} running, ${fmt(count('interrupted') + count('partial'))} interrupted, ${fmt(count('not-started'))} not started, ${fmt(growing)} grown) | ${fmt(left)} sites`);
  out.push(`Sites      : ${fmt(stored)} of ${fmt(totalSites)} scraped (${pct(stored, totalSites)}) | ${fmt(left)} left`);
  out.push(`Categories : ${fmt(r.categories.length)} | ${fmt(catCount('done'))} done | ${fmt(catCount('running') + catCount('in progress'))} in progress | ${fmt(catCount('not started'))} not started`);
  out.push(`Emails     : ${approx ? '~' : ''}${fmt(sum(r.lists, 'emails'))} (unique per finished list; ~ = counted per site so far)`);
  if (growing) out.push(`Grown      : ${growing} list(s) with an output have input sites with no stored result (the list grew after it was scraped); scrape them with --new-only`);

  out.push('', 'Categories');
  out.push(...table(['Category', 'Lists', 'Sites', 'Left', 'Done', 'Status', 'Emails'], r.categories.map((c) => [
    c.cat, `${c.listsDone}/${c.lists}`, `${fmt(c.stored)}/${fmt(c.total)}`, fmt(c.left), pct(c.stored, c.total), c.state, `${c.emailsApprox ? '~' : ''}${fmt(c.emails)}`,
  ]), [0, 5]));

  const shown = r.lists.filter((x) => opts.all || x.state !== 'done' || x.grew);
  out.push('', opts.all ? 'Lists' : `Lists not finished (${shown.length})`);
  if (!shown.length) out.push('  none');
  else out.push(...table(['List', 'State', 'Sites', 'Left', 'With emails', 'Failed', 'Emails'], shown.map((x) => [
    x.id, x.grew ? 'grown' : x.state.replace('-', ' '), `${fmt(x.stored)}/${fmt(x.total)}`, fmt(x.left), fmt(x.withEmails), fmt(x.failed), `${x.emailsApprox ? '~' : ''}${fmt(x.emails)}`,
  ]), [0, 1]));
  for (const x of r.lists.filter((l) => l.error)) out.push(`  ! ${x.id}: ${x.error}`);

  out.push('', 'Running now');
  if (!r.active.length) out.push('  no scrape is running');
  for (const a of r.active) {
    out.push(`  run ${a.run} (pid ${a.pid})${a.startedAt ? `, started ${stamp(a.startedAt)}, running ${dur(r.at - a.startedAt)}` : ''}: ${a.lists} list(s), ${fmt(a.left)} sites left${a.options ? `; ${a.options}` : ''}`);
  }
  if (r.speed) {
    const s = r.speed;
    out.push(`  speed: ${fmt(s.sites)} sites in the last ${s.minutes} min (${s.perMinute.toFixed(1)}/min)${s.etaMinutes !== undefined ? `; about ${dur(s.etaMinutes * 60_000)} left for the running lists at this speed (rough: sites vary a lot)` : ''}`);
  }

  const more: string[] = [];
  if (r.retry.failed) more.push(`${fmt(r.retry.failed)} sites failed with no emails (--retry-failed)`);
  if (r.retry.budgetQueued) more.push(`${fmt(r.retry.budgetQueued)} ran out of time (--retry-budget-queued)`);
  if (r.retry.capped) more.push(`${fmt(r.retry.capped)} hit the page cap (--retry-capped)`);
  if (r.retry.rateLimited) more.push(`${fmt(r.retry.rateLimited)} had pages refused with 429/503 (--retry-rate-limited)`);
  if (more.length) out.push('', 'Retry candidates', ...more.map((m) => `  ${m}`));
  const reasons = Object.entries(r.failures).sort((a, b) => b[1] - a[1]);
  if (reasons.length) out.push('', `Failures in finished lists: ${reasons.map(([k, v]) => `${k}=${fmt(v)}`).join(', ')}`);
  if (r.staleLocks.length) out.push('', 'Stale locks (their run is gone; the next run takes them over)', ...r.staleLocks.map((l) => `  ${l.list} (pid ${l.pid})`));
  if (r.orphans.length) {
    const interrupted = r.orphans.filter((o) => o.state === 'interrupted');
    out.push('', `Not under websites/ any more: ${r.orphans.length} list(s) with stored results${interrupted.length ? `; interrupted: ${interrupted.map((o) => o.id).join(', ')}` : ''}`);
  }
  out.push('', `Database: ${mb(r.dbBytes)}${r.lastRunEnd ? `; last run finished ${stamp(r.lastRunEnd)}` : ''}`);
  return out;
}

export async function main(argv: string[], outDir = OUT_DIR, say: (s: string) => void = console.log, inDir = IN_DIR): Promise<number> {
  const a = parseArgs(argv);
  if (typeof a === 'string') {
    say(`${a}\n\n${HELP}`);
    return 2;
  }
  if (a.help) {
    say(HELP);
    return 0;
  }
  const found = new Set(findInputs(inDir).map((f) => groupOf(f, inDir, outDir)));
  const unknown = (a.categories ?? []).filter((c) => !found.has(c));
  if (unknown.length) {
    say(`no such category under ${path.relative(ROOT, inDir) || inDir}/: ${unknown.join(', ')}\nCategories: ${[...found].sort().join(', ')}`);
    return 2;
  }
  const db = await Db.open(outDir, { readOnly: true });
  try {
    const report = await buildReport(db, inDir, outDir, a.categories);
    if (a.json) say(JSON.stringify(report, null, 2));
    else for (const line of formatReport(report, { all: a.all, scoped: !!a.categories })) say(line);
    return 0;
  } finally {
    await db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
