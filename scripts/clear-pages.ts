/**
 * Clears the page cache (table `pages` in results/db/scraper.db): every stored page, or only outdated ones.
 * Nothing else is touched: lists, site results, emails and run history stay, so --summary-only, resume and the
 * --retry-* flags keep working. A deleted page is simply fetched in full again by the next scrape that reaches it.
 *
 *   npm run db:clear-pages -- --older-than            # pages fetched more than 30 days ago; shows counts, writes nothing
 *   npm run db:clear-pages -- --older-than=90         # more than 90 days ago
 *   npm run db:clear-pages -- --all                   # every stored page
 *   npm run db:clear-pages -- --all --write           # actually delete, then VACUUM to give the space back
 *   ... --no-vacuum                                   # delete without the VACUUM
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DEFAULT_REVALIDATE_DAYS } from '../src/cli.js';
import { Db } from '../src/db/open.js';
import type { PageCount } from '../src/db/pages-repo.js';
import { OUT_DIR } from '../src/paths.js';

const DAY = 86_400_000;

export interface ClearArgs {
  all: boolean;
  days?: number; // --older-than
  write: boolean;
  vacuum: boolean;
  help: boolean;
}

/** The command line, or an error message. */
export function parseArgs(argv: string[]): ClearArgs | string {
  const a: ClearArgs = { all: false, write: false, vacuum: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const m = /^--older-than(?:=(.*))?$/.exec(arg);
    if (m) {
      let v = m[1];
      if (v === undefined && argv[i + 1] !== undefined && /^\d+$/.test(argv[i + 1])) v = argv[++i];
      const days = v === undefined ? DEFAULT_REVALIDATE_DAYS : Number(v);
      if (!Number.isFinite(days) || days < 0 || (v !== undefined && !/^\d+(\.\d+)?$/.test(v))) return `--older-than needs a number of days, got "${v}"`;
      a.days = days;
    } else if (arg === '--all') a.all = true;
    else if (arg === '--write') a.write = true;
    else if (arg === '--no-vacuum') a.vacuum = false;
    else if (arg === '--help' || arg === '-h') a.help = true;
    else return `unknown option ${arg}`;
  }
  if (a.help) return a;
  if (a.all === (a.days !== undefined)) return 'give exactly one of --all or --older-than[=DAYS]';
  return a;
}

const HELP = `Clears the page cache (table "pages" in results/db/scraper.db).

  --older-than[=DAYS]  pages fetched more than DAYS days ago (default ${DEFAULT_REVALIDATE_DAYS})
  --all                every stored page
  --write              actually delete; without it only the counts are shown and nothing is written
  --no-vacuum          skip the VACUUM after deleting (the file keeps its size; SQLite reuses the space)

Only stored pages are deleted: lists, site results, emails and run history stay. The next scrape fetches a deleted
page in full again (no "not modified" revalidation). Refused while a scrape is running. VACUUM rewrites the whole
database and needs free disk space about the size of the file.`;

const fmt = (n: number) => n.toLocaleString('en');
const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(0)} MB`;

function sizeOf(file: string): number {
  let s = 0;
  for (const ext of ['', '-wal']) {
    try { s += fs.statSync(file + ext).size; } catch { /* none */ }
  }
  return s;
}

function describe(c: PageCount): string {
  return `${fmt(c.total)} pages (${fmt(c.http)} http, ${fmt(c.browser)} browser; ${fmt(c.gone)} of them known 404s)`;
}

export async function main(argv: string[], outDir = OUT_DIR, say: (s: string) => void = console.log): Promise<number> {
  const a = parseArgs(argv);
  if (typeof a === 'string') {
    say(`${a}\n\n${HELP}`);
    return 2;
  }
  if (a.help) {
    say(HELP);
    return 0;
  }
  const cutoff = a.all ? null : Date.now() - a.days! * DAY;
  const what = a.all ? 'every stored page' : `pages fetched more than ${a.days} days ago (before ${new Date(cutoff!).toISOString().slice(0, 10)})`;
  const db = await Db.open(outDir, { readOnly: !a.write });
  try {
    const file = db.files.sqlite;
    say(`counting the stored pages (one pass over the table)…`);
    const { stored: all, matching: match } = await db.pages.count(cutoff);
    say(`database: ${file} (${mb(sizeOf(file))})`);
    say(`stored:   ${describe(all)}`);
    say(`matching ${what}: ${describe(match)}; ${fmt(all.total - match.total)} would stay`);
    if (!a.write) {
      say('dry run: nothing deleted. Add --write to delete them.');
      return 0;
    }
    const busy = await db.liveLocks();
    if (busy.length) {
      say(`refused: a scrape is running (${busy.map((b) => `${b.list}, pid ${b.pid}`).join('; ')}). Run this when it has finished.`);
      return 1;
    }
    if (!match.total) {
      say('nothing to delete.');
      return 0;
    }
    const before = sizeOf(file);
    const deleted = await db.pages.deleteOlderThan(cutoff, (n) => say(`  deleted ${fmt(n)} of ${fmt(match.total)}`));
    say(`deleted ${fmt(deleted)} pages.`);
    if (a.vacuum) {
      say('VACUUM (rewrites the database; this can take a while)…');
      await db.pages.compact();
      say(`file size: ${mb(before)} -> ${mb(sizeOf(file))}`);
    }
    return 0;
  } finally {
    await db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
