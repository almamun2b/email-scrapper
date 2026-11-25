/**
 * Adds a CSV of candidate sites to a list in a category folder. New sites go into the list's newest file (the
 * unnumbered `<list>.<cc>.csv` counts as the first) while that file has not been scraped yet (no
 * results/emails/<category>/<file> output); once it has, they start the next number (`<list>-2.<cc>.csv`, `-3`, ...).
 * A scraped file is never added to. Only sites that are in no CSV of the category yet (same host + path as
 * `readSites()` dedupes) and are not ordering platforms, social pages or directories are added.
 *
 *   npx tsx scripts/new-list.ts <category> <list> <cc> <candidates.csv> [--dry-run] [--only-country] [--keep-gov] [--block=a.com,b.com] [--exclude=a.com,b.com/page]
 *   npx tsx scripts/new-list.ts dentists-au dentists au /scratch/au.candidates.csv --dry-run
 *
 * One unscraped file per list (owner decision 2026-11-25): every batch, from any source or session, joins that file
 * until it is scraped. `--append` is accepted for old commands and changes nothing (it is the default now).
 *
 * Government and education sites of any country (gov.au, govt.nz, gov.uk, gc.ca, .gov, ac.uk, edu.*: `isOfficial()`)
 * are dropped like platforms; `--keep-gov` keeps them for sectors that need them. `--exclude=` adds domains (any page
 * on them) or host/paths (that page) to the category's `websites/<category>/.exclude` file (not on --dry-run, where
 * they only apply to this run): sites removed by hand stay out of every later batch and of validate-lists.ts.
 *
 * `--only-country` also drops sites whose domain ends in another country's code (`.co.uk` in an `au` list); generic
 * domains (`.com`, `.net`, `.shop`, ...) and the target country's own (`.com.au`) stay.
 *
 * Platforms are the domains in src/data/blocked-domains.txt; `--block=` adds more for one run. The report also lists
 * "shared domains" (5+ candidate rows on one registrable domain, with how many distinct names): many names on one domain
 * is a platform nobody listed yet, one name on many pages is a chain. It also lists "platform-looking hosts" with any
 * number of rows (`app.`, `book.`, `bookings.`, `order.`, `portal.`, `my.` …: an ordering or booking page on someone else's
 * domain, which a 5-row threshold misses). Nothing is dropped because of either report.
 *
 * The candidates need a website column (same detection as any input list) and may have a name column.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stringify } from 'csv-stringify/sync';
import { getDomain, parse as parseHost } from 'tldts';
import { readSites, siteKey } from '../src/input.js';
import { fileLayout, IN_DIR, OUT_DIR } from '../src/paths.js';

/** Registrable domains that are never a business's own site (social, directories, ordering, booking, marketplaces), from
 * src/data/blocked-domains.txt. `--block=a.com,b.com` adds more for one run (`blockDomains()`). */
export const BLOCKED_DOMAINS = new Set(
  fs.readFileSync(new URL('../src/data/blocked-domains.txt', import.meta.url), 'utf8').split('\n')
    .map((l) => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean),
);

/** Adds domains (or URLs/hosts, reduced to their registrable domain) to BLOCKED_DOMAINS for this run. */
export function blockDomains(list: string[]): void {
  for (const raw of list) {
    const v = raw.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split('/')[0];
    if (v) BLOCKED_DOMAINS.add(getDomain(v) ?? v);
  }
}

/** Labels of a public suffix that mark government or education registries in any country: gov.au, govt.nz, gov.uk,
 * gc.ca, gouv.fr, gob.mx, go.jp, ac.uk, edu.au, k12.ca.us … and the plain .gov / .mil / .edu endings. */
const OFFICIAL_LABELS = new Set(['gov', 'govt', 'gouv', 'gob', 'go', 'gv', 'gc', 'mil', 'edu', 'ac', 'sch', 'k12', 'school', 'schools']);
const OFFICIAL_TLDS = new Set(['gov', 'mil', 'edu']); // single-label endings; .ac / .go alone are ordinary (Ascension Island)

/** A government or education site (councils, agencies, schools, universities) in any country, by its public suffix. */
export function isOfficial(url: string): boolean {
  const suffix = parseHost(new URL(url).hostname).publicSuffix ?? '';
  const labels = suffix.toLowerCase().split('.');
  if (labels.length === 1) return OFFICIAL_TLDS.has(labels[0]);
  return labels.some((l) => OFFICIAL_LABELS.has(l));
}

/**
 * Never a business's own site: a platform from src/data/blocked-domains.txt (or --block), and, unless `keepGov`,
 * a government or education site (they list places, they are not the business). Sectors that need those sites
 * (political lists, schools) pass --keep-gov.
 */
export function isBlocked(url: string, keepGov = false): boolean {
  if (!keepGov && isOfficial(url)) return true;
  const d = getDomain(new URL(url).hostname);
  return !!d && BLOCKED_DOMAINS.has(d);
}

/** A category's own exclusions (websites/<category>/.exclude): sites removed by hand that a later batch must not bring back. */
export interface Exclusions { domains: Set<string>; keys: Set<string> }

export const EXCLUDE_FILE = '.exclude';

/** One entry per line, `#` comments: a domain (`acme.com.au`, any host under it) or a host/path (`acme.com.au/shop`, that page). */
export function loadExclusions(dir: string): Exclusions {
  const ex: Exclusions = { domains: new Set(), keys: new Set() };
  const file = path.join(dir, EXCLUDE_FILE);
  if (!fs.existsSync(file)) return ex;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) addExclusion(ex, raw.replace(/#.*/, ''));
  return ex;
}

function addExclusion(ex: Exclusions, raw: string): string | undefined {
  const v = raw.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  if (!v) return undefined;
  if (v.includes('/')) { ex.keys.add(siteKey(`https://${v}`)); return v; }
  ex.domains.add(getDomain(v) ?? v);
  return getDomain(v) ?? v;
}

export function isExcluded(url: string, ex: Exclusions): boolean {
  if (!ex.domains.size && !ex.keys.size) return false;
  const host = new URL(url).hostname.toLowerCase();
  return ex.domains.has(getDomain(host) ?? host) || ex.keys.has(siteKey(url));
}

/** Adds entries to websites/<category>/.exclude (created with a header) and returns the ones that were new. */
export function saveExclusions(dir: string, entries: string[]): string[] {
  const ex = loadExclusions(dir);
  const before = new Set([...ex.domains, ...ex.keys]);
  const added: string[] = [];
  for (const e of entries) {
    const v = addExclusion(ex, e);
    if (v && !before.has(v) && !before.has(siteKey(`https://${v}`)) && !added.includes(v)) added.push(v);
  }
  if (!added.length) return added;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, EXCLUDE_FILE);
  const head = fs.existsSync(file) ? '' : '# Sites removed from this category by hand; new-list.ts and validate-lists.ts never add them back.\n# One per line: a domain (any page on it) or a host/path (that page only).\n';
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.appendFileSync(file, head + (old && !old.endsWith('\n') ? '\n' : '') + added.join('\n') + '\n');
  return added;
}

/** Two-letter endings that local businesses use as ordinary generic domains (`.co`, `.io`, `.cc`, `.ly`, ...), not as a country marker. */
export const GENERIC_CC_TLDS = new Set(['co', 'io', 'me', 'tv', 'ai', 'cc', 'ly', 'gd', 'to', 'fm', 'app']);

/** True when the site's domain ends in another country's code (`.co.uk` in an AU list, `.com.au` in an NZ one).
 * Generic endings (`.com`, `.net`, `.shop`, `.melbourne`, GENERIC_CC_TLDS) and the target country's own are kept. */
export function foreignTld(url: string, cc: string): boolean {
  const suffix = parseHost(new URL(url).hostname).publicSuffix;
  const tld = suffix?.split('.').pop() ?? '';
  return tld.length === 2 && tld !== cc.toLowerCase() && !GENERIC_CC_TLDS.has(tld);
}

/** The next free file name for `list` in `dir`: the unnumbered file counts as 1, so the first new one is `-2`. */
export function nextListName(dir: string, list: string, cc: string): string {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${esc(list)}(?:-(\\d+))?\\.${esc(cc)}\\.csv$`, 'i');
  let max = 0;
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const m = re.exec(f);
    if (m) max = Math.max(max, m[1] ? Number(m[1]) : 1);
  }
  return max === 0 ? `${list}.${cc}.csv` : `${list}-${max + 1}.${cc}.csv`;
}

/** Whether a list file has been scraped: its output CSV exists in results/emails/<category>/ (the folder `dir` names the category). */
export function isScraped(dir: string, file: string, outDir = OUT_DIR): boolean {
  return fs.existsSync(fileLayout(path.basename(path.resolve(dir)), path.basename(file, path.extname(file)), outDir).outFile);
}

/**
 * Where new sites for `list` go: its newest file (the unnumbered one counts as 1) while that file is not scraped yet,
 * else the next number. A list with no file yet starts with the unnumbered `<list>.<cc>.csv`.
 */
export function targetListName(dir: string, list: string, cc: string, outDir = OUT_DIR): string {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${esc(list)}(?:-(\\d+))?\\.${esc(cc)}\\.csv$`, 'i');
  let max = 0;
  let newest = '';
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const m = re.exec(f);
    const n = m ? (m[1] ? Number(m[1]) : 1) : 0;
    if (n > max) { max = n; newest = f; }
  }
  if (!max) return `${list}.${cc}.csv`;
  return isScraped(dir, newest, outDir) ? `${list}-${max + 1}.${cc}.csv` : newest;
}

export interface NewList {
  file: string;
  rows: { name: string; website: string }[];
  candidates: number;
  invalid: number;
  blocked: number; // platforms, and government/education sites unless keepGov
  excluded: number; // in the category's .exclude file
  foreign: number; // another country's domain, only counted with onlyCountry
  known: number; // already in a CSV of the category
  repeated: number; // twice among the candidates
  /** Registrable domains with SHARED_MIN or more candidate rows (after blocking), most rows first: many distinct names
   * on one domain is usually a platform to block, one name on many pages a chain. Report only. */
  shared: { domain: string; rows: number; names: number }[];
  /** Hosts whose first label reads like an app, booking or ordering page (PLATFORM_HOST), any row count, most rows first.
   * Report only: check them and add the real platforms to src/data/blocked-domains.txt. */
  platformHosts: { host: string; domain: string; rows: number }[];
}

export const SHARED_MIN = 5;
/** First host labels of hosted app, booking and ordering pages (`app.squareup.com`, `bookings.obeeapp.com`). */
export const PLATFORM_HOST = /^(app|apps|book|booking|bookings|order|orders|ordering|portal|my|reservations?)\./i;

/** The new sites for `list` and the file they go into (`targetListName`). Writes nothing. */
export interface BuildOptions {
  onlyCountry?: boolean;
  keepGov?: boolean;
  /** Exclusions for this run on top of the category's .exclude file (a dry run's --exclude, not saved). */
  exclude?: string[];
  outDir?: string;
}

export function buildList(dir: string, list: string, cc: string, candidatesFile: string, opts: BuildOptions = {}): NewList {
  const { onlyCountry = false, keepGov = false, outDir = OUT_DIR } = opts;
  const exclusions = loadExclusions(dir);
  for (const e of opts.exclude ?? []) addExclusion(exclusions, e);
  const known = new Set<string>();
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.csv')) : []) {
    for (const s of readSites(path.join(dir, f)).sites) known.add(siteKey(s));
  }
  const input = readSites(candidatesFile);
  const out: NewList = { file: path.join(dir, targetListName(dir, list, cc, outDir)), rows: [], candidates: input.sites.length + input.duplicates, invalid: input.invalid, blocked: 0, excluded: 0, foreign: 0, known: 0, repeated: input.duplicates, shared: [], platformHosts: [] };
  const byDomain = new Map<string, Set<string>>();
  const rowsOf = new Map<string, number>();
  const hostRows = new Map<string, number>();
  for (const s of input.sites) {
    if (isBlocked(s, keepGov)) { out.blocked++; continue; }
    if (isExcluded(s, exclusions)) { out.excluded++; continue; }
    const host = new URL(s).hostname.toLowerCase().replace(/^www\./, '');
    const d = getDomain(host) ?? host;
    if (PLATFORM_HOST.test(host) && host !== d) hostRows.set(host, (hostRows.get(host) ?? 0) + 1);
    rowsOf.set(d, (rowsOf.get(d) ?? 0) + 1);
    if (!byDomain.has(d)) byDomain.set(d, new Set());
    byDomain.get(d)!.add((input.names.get(s) ?? '').trim().toLowerCase());
    if (onlyCountry && foreignTld(s, cc)) { out.foreign++; continue; }
    const k = siteKey(s);
    if (known.has(k)) { out.known++; continue; }
    known.add(k);
    const url = new URL(s);
    url.hash = '';
    out.rows.push({ name: input.names.get(s) ?? url.hostname.replace(/^www\./, ''), website: url.toString().replace(/\/$/, '') });
  }
  out.shared = [...rowsOf].filter(([, n]) => n >= SHARED_MIN).map(([domain, rows]) => ({ domain, rows, names: byDomain.get(domain)!.size }))
    .sort((a, b) => b.rows - a.rows || a.domain.localeCompare(b.domain));
  out.platformHosts = [...hostRows].map(([host, rows]) => ({ host, domain: getDomain(host) ?? host, rows }))
    .sort((a, b) => b.rows - a.rows || a.host.localeCompare(b.host));
  return out;
}

/**
 * Writes the new rows: a new file with a header, or appended to the existing (unscraped) one in that file's own line
 * ending and on a new line. A file that is CRLF at the top and LF further down used to lose rows in the CSV reader.
 */
export function writeList(r: Pick<NewList, 'file' | 'rows'>): 'written' | 'added' {
  fs.mkdirSync(path.dirname(r.file), { recursive: true });
  const exists = fs.existsSync(r.file);
  const old = exists ? fs.readFileSync(r.file, 'utf8') : '';
  const crlf = old.includes('\r\n');
  const csv = stringify(r.rows, { header: !exists, columns: ['name', 'website'], record_delimiter: crlf ? 'windows' : 'unix' });
  if (!exists) { fs.writeFileSync(r.file, csv); return 'written'; }
  fs.appendFileSync(r.file, (old && !old.endsWith('\n') ? (crlf ? '\r\n' : '\n') : '') + csv);
  return 'added';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry-run');
  const onlyCountry = args.includes('--only-country');
  const keepGov = args.includes('--keep-gov');
  blockDomains(args.filter((a) => a.startsWith('--block=')).flatMap((a) => a.slice('--block='.length).split(',')));
  const exclude = args.filter((a) => a.startsWith('--exclude=')).flatMap((a) => a.slice('--exclude='.length).split(',')).filter((e) => e.trim());
  const [category, list, cc, candidates] = args.filter((a) => !a.startsWith('--'));
  if (!category || !list || !cc || !candidates) {
    console.error('usage: new-list.ts <category> <list> <cc (any country code)> <candidates.csv> [--dry-run] [--only-country] [--keep-gov] [--block=a.com,b.com] [--exclude=a.com,b.com/page]');
    process.exit(2);
  }
  const dir = path.join(IN_DIR, category);
  if (exclude.length) {
    if (dry) console.log(`--exclude: would add to ${path.join(dir, EXCLUDE_FILE)}: ${exclude.join(', ')}`);
    else { const added = saveExclusions(dir, exclude); console.log(`--exclude: ${added.length ? `added ${added.join(', ')} to` : 'already in'} ${path.join(dir, EXCLUDE_FILE)}`); }
  }
  const r = buildList(dir, list, cc, candidates, { onlyCountry, keepGov, exclude });
  console.log(`${r.file}: ${r.rows.length} new sites from ${r.candidates} candidates (invalid ${r.invalid}, blocked platforms and gov/edu ${r.blocked}, excluded ${r.excluded}, other-country domains ${r.foreign}, already in the category ${r.known}, repeated ${r.repeated})`);
  if (r.shared.length) {
    console.log(`shared domains (${SHARED_MIN}+ candidate rows; many names = platform to block with --block or src/data/blocked-domains.txt, one name = chain for split-chains.py):`);
    for (const x of r.shared.slice(0, 20)) console.log(`  ${x.domain}: ${x.rows} rows, ${x.names} names`);
    if (r.shared.length > 20) console.log(`  … ${r.shared.length - 20} more`);
  }
  if (r.platformHosts.length) {
    console.log('platform-looking hosts (app/booking/ordering pages, any row count; block the real platforms with --block or src/data/blocked-domains.txt):');
    console.log('  ' + r.platformHosts.slice(0, 20).map((x) => `${x.host} ${x.rows}`).join(', ') + (r.platformHosts.length > 20 ? `, … ${r.platformHosts.length - 20} more` : ''));
  }
  if (!dry && r.rows.length) {
    console.log(writeList(r) === 'added' ? `added to ${path.basename(r.file)} (not scraped yet)` : 'written');
  } else if (dry) console.log('dry run: nothing written');
}
