/**
 * Candidate places or organisations of any sector, with an official website, from Wikidata (free, no key), for
 * scripts/split-candidates.py and scripts/new-list.ts.
 *
 *   npx tsx scripts/wikidata-places.ts <cc> <out.csv> --class=Q… [--class=Q… ...] [--name=<regex>] [--country=Q…]
 *   npx tsx scripts/wikidata-places.ts --find-class='<words>'     # look up class ids (QIDs) by label, prints id, label, description
 *
 *   zoos         --class=Q43501
 *   theme parks  --class=Q194195 --class=Q2416723
 *   dentists     --class=Q12013238
 *
 * A place fits when it is an instance of a --class or of any subclass of it (wdt:P31/wdt:P279*), its country (P17) is
 * the target country and it has an official website (P856). Items with a dissolution or closing date (P576, P3999) are
 * skipped. The country's item comes from src/data/countries.json by its two-letter code (any country);
 * `--country=Q…` overrides it.
 * `--name` keeps only rows whose English label matches (case-insensitive).
 *
 * One request per class, one at a time, retried with back-off on 429/5xx/timeouts (the public endpoint allows a few
 * requests per minute per client). Writes `name,website,category,locality` (category is the class's English label,
 * locality the P131 label), the same columns as overture-places.py and fsq-places.py. Wikidata covers notable places
 * only (big zoos, theme parks, museums, universities), so it fills gaps of the bulk sources rather than replacing them.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { stringify } from 'csv-stringify/sync';
import { country as countryOf, unknownCountry } from '../src/countries.js';

const ENDPOINT = 'https://query.wikidata.org/sparql';
const SEARCH = 'https://www.wikidata.org/w/api.php';
const UA = 'email-scrapper-list-builder/1.0 (wikidata-places.ts)';
const TRIES = 4;
const QID = /^Q\d+$/;

export interface Row { name: string; website: string; category: string; locality: string }
interface Binding { [k: string]: { value: string } | undefined }
interface SparqlJson { results?: { bindings?: Binding[] } }

export function buildQuery(classId: string, countryId: string): string {
  if (!QID.test(classId) || !QID.test(countryId)) throw new Error(`not a Wikidata id: ${classId} / ${countryId}`);
  return `SELECT ?item ?itemLabel ?website ?classLabel ?placeLabel WHERE {
  BIND(wd:${classId} AS ?class)
  ?item wdt:P31/wdt:P279* ?class ;
        wdt:P17 wd:${countryId} ;
        wdt:P856 ?website .
  FILTER NOT EXISTS { ?item wdt:P576 ?dissolved }
  FILTER NOT EXISTS { ?item wdt:P3999 ?closed }
  OPTIONAL { ?item wdt:P131 ?place }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}`;
}

/** Rows of one SPARQL answer: one per item and website, label-less items (label = QID) get an empty name. */
export function parseBindings(json: SparqlJson, nameRe?: RegExp): Row[] {
  const rows = new Map<string, Row>();
  for (const b of json.results?.bindings ?? []) {
    const website = b.website?.value?.trim();
    const item = b.item?.value ?? '';
    if (!website || !/^https?:\/\//i.test(website)) continue;
    let name = b.itemLabel?.value?.trim() ?? '';
    if (QID.test(name)) name = '';
    if (nameRe && !nameRe.test(name)) continue;
    const key = `${item}|${website.toLowerCase()}`;
    if (rows.has(key)) continue; // several P131 values: keep the first
    const place = b.placeLabel?.value ?? '';
    rows.set(key, { name, website, category: b.classLabel?.value ?? '', locality: QID.test(place) ? '' : place });
  }
  return [...rows.values()];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string): Promise<unknown> {
  let wait = 5_000;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/sparql-results+json, application/json', 'user-agent': UA }, signal: AbortSignal.timeout(90_000) });
      if (res.ok) return await res.json();
      const retryAfter = Number(res.headers.get('retry-after'));
      await res.body?.cancel();
      if (attempt >= TRIES || (res.status !== 429 && res.status < 500)) throw new Error(`HTTP ${res.status}`);
      if (retryAfter > 0) wait = Math.min(retryAfter * 1000, 120_000);
      console.error(`  HTTP ${res.status}, retry in ${Math.round(wait / 1000)} s`);
    } catch (err) {
      if (attempt >= TRIES || (err as Error).message.startsWith('HTTP ')) throw err;
      console.error(`  ${(err as Error).message}, retry in ${Math.round(wait / 1000)} s`);
    }
    await sleep(wait);
    wait *= 2;
  }
}

async function findClass(words: string): Promise<void> {
  const url = `${SEARCH}?${new URLSearchParams({ action: 'wbsearchentities', search: words, language: 'en', type: 'item', limit: '10', format: 'json' })}`;
  const json = (await getJson(url)) as { search?: { id: string; label?: string; description?: string }[] };
  for (const s of json.search ?? []) console.log(`${s.id}\t${s.label ?? ''}\t${s.description ?? ''}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const opt = (k: string) => args.filter((a) => a.startsWith(`--${k}=`)).map((a) => a.slice(k.length + 3));
  const find = opt('find-class')[0];
  if (find) {
    await findClass(find);
    process.exit(0);
  }
  const [cc, out] = args.filter((a) => !a.startsWith('--'));
  const classes = opt('class');
  const country = opt('country')[0] ?? (cc ? countryOf(cc)?.wikidata ?? undefined : undefined);
  if (cc && out && classes.length && !country) { console.error(unknownCountry(cc, 'Wikidata id')); process.exit(2); }
  const nameArg = opt('name')[0];
  if (!out || !country || !classes.length) {
    console.error("usage: wikidata-places.ts <cc> <out.csv> --class=Q… [--class=Q…] [--name=<regex>] [--country=Q…]\n       wikidata-places.ts --find-class='<words>'");
    process.exit(2);
  }
  const nameRe = nameArg ? new RegExp(nameArg, 'i') : undefined;
  const all = new Map<string, Row>();
  for (const c of classes) {
    const q = buildQuery(c, country);
    try {
      const rows = parseBindings((await getJson(`${ENDPOINT}?${new URLSearchParams({ query: q, format: 'json' })}`)) as SparqlJson, nameRe);
      let added = 0;
      for (const r of rows) {
        const key = `${r.name}|${r.website}`.toLowerCase();
        if (!all.has(key)) { all.set(key, r); added++; }
      }
      console.error(`${c} (${rows[0]?.category ?? 'no rows'}): ${rows.length} rows, ${added} new (total ${all.size})`);
    } catch (err) {
      console.error(`${c}: failed (${(err as Error).message}); run again later`);
    }
    await sleep(1_500);
  }
  fs.writeFileSync(out, stringify([...all.values()], { header: true, columns: ['name', 'website', 'category', 'locality'] }));
  console.error(`${all.size} candidates → ${out}`);
}
