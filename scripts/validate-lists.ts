/**
 * Checks website lists before they are scraped: invalid URLs, platform/social/directory/.edu sites and duplicates
 * (same host + path, as `readSites()` dedupes) inside a file and across the files of a category folder.
 *
 *   npx tsx scripts/validate-lists.ts <category-dir|file.csv>... [--write] [--only-country[=cc]] [--keep-gov] [--block=a.com,b.com]
 *   npx tsx scripts/validate-lists.ts websites/cafes-au websites/cafes-nz --only-country
 *
 * `--only-country` also flags sites whose domain ends in another country's code (generic domains and the target
 * country's own stay). The country is the `<cc>` of each file name (`cafes.au.csv`), or `=cc` for every file.
 * Platforms are the domains in src/data/blocked-domains.txt, plus any given with `--block=` (as in new-list.ts), and,
 * unless `--keep-gov`, government and education sites of any country. Sites in the category's `.exclude` file
 * (websites/<category>/.exclude, see new-list.ts) are flagged too.
 *
 * A dry run by default. `--write` rewrites the offending files without those rows, but only files that have not been
 * scraped yet (a scraped list is never edited, owner rule 2026-11-25); a duplicate is removed from the later file,
 * scraped files come first, then the rest by name.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stringify } from 'csv-stringify/sync';
import { readSites, siteKey } from '../src/input.js';
import { blockDomains, foreignTld, isBlocked, isExcluded, isScraped, loadExclusions } from './new-list.js';

export interface FileReport {
  file: string;
  rows: { name: string; website: string }[]; // rows worth keeping
  total: number; // distinct sites the file's own reader found
  invalid: number;
  blocked: number; // platforms, and government/education sites unless keepGov
  excluded: number; // in the category's .exclude file
  foreign: number; // another country's domain (only with the country option)
  repeated: number; // twice in the file
  known: number; // already in an earlier file of the category
  noName: number;
}

/** Validate `files` in the given order; a site already seen in an earlier file counts as `known` in the later one. */
export function validateFiles(files: string[], country?: string | true, keepGov = false): FileReport[] {
  const seen = new Set<string>();
  const exclusions = new Map<string, ReturnType<typeof loadExclusions>>();
  return files.map((file) => {
    const input = readSites(file);
    const dir = path.dirname(path.resolve(file));
    if (!exclusions.has(dir)) exclusions.set(dir, loadExclusions(dir));
    const ex = exclusions.get(dir)!;
    const r: FileReport = { file, rows: [], total: input.sites.length, invalid: input.invalid, blocked: 0, excluded: 0, foreign: 0, repeated: input.duplicates, known: 0, noName: 0 };
    const own = new Set<string>();
    const cc = country === true ? /\.([a-z]{2})\.csv$/i.exec(file)?.[1] : country;
    for (const s of input.sites) {
      if (isBlocked(s, keepGov)) { r.blocked++; continue; }
      if (isExcluded(s, ex)) { r.excluded++; continue; }
      if (cc && foreignTld(s, cc)) { r.foreign++; continue; }
      const k = siteKey(s);
      if (seen.has(k)) { r.known++; continue; }
      own.add(k);
      const url = new URL(s);
      url.hash = '';
      const name = input.names.get(s) ?? '';
      if (!name) r.noName++;
      r.rows.push({ name: name || url.hostname.replace(/^www\./, ''), website: url.toString().replace(/\/$/, '') });
    }
    for (const k of own) seen.add(k);
    return r;
  });
}

const dropped = (r: FileReport) => r.invalid + r.blocked + r.excluded + r.foreign + r.repeated + r.known;

const scraped = (file: string) => isScraped(path.dirname(path.resolve(file)), file);

function csvFiles(arg: string): string[] {
  if (fs.statSync(arg).isDirectory()) return fs.readdirSync(arg).filter((f) => f.toLowerCase().endsWith('.csv')).map((f) => path.join(arg, f));
  return [arg];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const onlyArg = args.find((a) => a === '--only-country' || a.startsWith('--only-country='));
  const country = onlyArg ? (onlyArg.split('=')[1]?.toLowerCase() ?? true) : undefined;
  const keepGov = args.includes('--keep-gov');
  blockDomains(args.filter((a) => a.startsWith('--block=')).flatMap((a) => a.slice('--block='.length).split(',')));
  const targets = args.filter((a) => !a.startsWith('--'));
  if (!targets.length) {
    console.error('usage: validate-lists.ts <category-dir|file.csv>... [--write] [--only-country[=cc]] [--keep-gov] [--block=a.com,b.com]');
    process.exit(2);
  }
  for (const t of targets) {
    const files = csvFiles(t).sort((a, b) => Number(scraped(b)) - Number(scraped(a)) || a.localeCompare(b));
    const reports = validateFiles(files, country, keepGov);
    console.log(`\n${t}: ${reports.reduce((n, r) => n + r.rows.length, 0)} unique sites in ${files.length} files`);
    for (const r of reports) {
      const done = scraped(r.file);
      console.log(`  ${path.basename(r.file)} ${done ? '(scraped) ' : ''}rows ${r.total + r.repeated + r.invalid} → keep ${r.rows.length}: invalid ${r.invalid}, blocked platforms and gov/edu ${r.blocked}, excluded ${r.excluded}, other-country domains ${r.foreign}, repeated in file ${r.repeated}, in an earlier file ${r.known}, without a name ${r.noName}`);
      if (!dropped(r)) continue;
      if (!write) continue;
      if (done) { console.log('    scraped file: not edited'); continue; }
      fs.writeFileSync(r.file, stringify(r.rows, { header: true, columns: ['name', 'website'] }));
      console.log('    rewritten');
    }
  }
  if (!write) console.log('\ndry run: nothing written (add --write to clean files not scraped yet)');
}
