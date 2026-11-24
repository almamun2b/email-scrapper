/**
 * Turns a CSV of candidate sites into a new list file in a category folder, never touching the existing ones:
 * the file is `<list>.<cc>.csv` if the category has no such list, else `<list>-2.<cc>.csv`, `-3`, ... It holds
 * only sites that are in no CSV of the category yet (same host + path as `readSites()` dedupes) and are not
 * ordering platforms, social pages or directories.
 *
 *   npx tsx scripts/new-list.ts <category> <list> <cc> <candidates.csv> [--dry-run] [--append] [--only-country] [--block=a.com,b.com]
 *   npx tsx scripts/new-list.ts dentists-au dentists au /scratch/au.candidates.csv --dry-run
 *
 * One unscraped numbered file per list: the first batch creates `-2` (or the next free number), later batches (any
 * session, until that file is scraped) use `--append`, which adds to that numbered file (never to the unnumbered base list).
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
import { IN_DIR } from '../src/paths.js';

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

export function isBlocked(url: string): boolean {
  const host = new URL(url).hostname;
  if (host.endsWith('.edu.au') || host.endsWith('.edu.nz') || host.endsWith('.ac.nz')) return true; // schools and universities are never the business
  if (host.endsWith('.gov.au') || host.endsWith('.govt.nz')) return true; // councils and agencies list places, they are not the business
  const d = getDomain(host);
  return !!d && BLOCKED_DOMAINS.has(d);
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

/** The highest numbered file (`-2` or more) of `list` in `dir`, or null. The unnumbered base list is never a target. */
export function currentListName(dir: string, list: string, cc: string): string | null {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${esc(list)}-(\\d+)\\.${esc(cc)}\\.csv$`, 'i');
  let max = 0;
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const m = re.exec(f);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max >= 2 ? `${list}-${max}.${cc}.csv` : null;
}

export interface NewList {
  file: string;
  rows: { name: string; website: string }[];
  candidates: number;
  invalid: number;
  blocked: number;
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

/** `append` adds to this session's numbered file instead of starting the next one (one new file per list per session). */
export function buildList(dir: string, list: string, cc: string, candidatesFile: string, append = false, onlyCountry = false): NewList {
  const known = new Set<string>();
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.csv')) : []) {
    for (const s of readSites(path.join(dir, f)).sites) known.add(siteKey(s));
  }
  const input = readSites(candidatesFile);
  const current = append ? currentListName(dir, list, cc) : null;
  const out: NewList = { file: path.join(dir, current ?? nextListName(dir, list, cc)), rows: [], candidates: input.sites.length + input.duplicates, invalid: input.invalid, blocked: 0, foreign: 0, known: 0, repeated: input.duplicates, shared: [], platformHosts: [] };
  const byDomain = new Map<string, Set<string>>();
  const rowsOf = new Map<string, number>();
  const hostRows = new Map<string, number>();
  for (const s of input.sites) {
    if (isBlocked(s)) { out.blocked++; continue; }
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

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry-run');
  const append = args.includes('--append');
  const onlyCountry = args.includes('--only-country');
  blockDomains(args.filter((a) => a.startsWith('--block=')).flatMap((a) => a.slice('--block='.length).split(',')));
  const [category, list, cc, candidates] = args.filter((a) => !a.startsWith('--'));
  if (!category || !list || !cc || !candidates) {
    console.error('usage: new-list.ts <category> <list> <cc (any country code)> <candidates.csv> [--dry-run] [--append] [--only-country] [--block=a.com,b.com]');
    process.exit(2);
  }
  const r = buildList(path.join(IN_DIR, category), list, cc, candidates, append, onlyCountry);
  console.log(`${r.file}: ${r.rows.length} new sites from ${r.candidates} candidates (invalid ${r.invalid}, blocked platforms ${r.blocked}, other-country domains ${r.foreign}, already in the category ${r.known}, repeated ${r.repeated})`);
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
    fs.mkdirSync(path.dirname(r.file), { recursive: true });
    const exists = fs.existsSync(r.file);
    const csv = stringify(r.rows, { header: !exists, columns: ['name', 'website'] });
    if (exists) fs.appendFileSync(r.file, csv);
    else fs.writeFileSync(r.file, csv);
    console.log('written');
  } else if (dry) console.log('dry run: nothing written');
}
