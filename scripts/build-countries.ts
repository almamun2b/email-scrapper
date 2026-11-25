/**
 * Builds src/data/countries.json: for every ISO 3166-1 alpha-2 code, the country's name, bounding box, Wikidata item
 * and Geofabrik .osm.pbf extract. The list-building scripts read it so any country code works without a hand-typed
 * --bbox / --country (overture-places.py, fetch-osm-places.ts, pbf-places.py, wikidata-places.ts).
 *
 *   npx tsx scripts/build-countries.ts            # fetch both sources, write the table
 *   npx tsx scripts/build-countries.ts --dry-run  # fetch and print a summary, write nothing
 *
 * Sources (see src/data/SOURCES.md): Geofabrik's download index with region shapes (download.geofabrik.de/index-v1.json,
 * about 3.5 MB) for the extract URL and the box, and one Wikidata SPARQL query (P297 = ISO alpha-2 code) for the item.
 * OVERRIDES keeps the hand-tuned boxes the scripts used before the table existed (AU, NZ). A box from a shape that
 * crosses the antimeridian spans the whole longitude range; give those countries an override.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { COUNTRIES_FILE, type Country } from '../src/countries.js';

const GEOFABRIK = 'https://download.geofabrik.de/index-v1.json';
const SPARQL = 'https://query.wikidata.org/sparql';
const UA = 'email-scrapper-list-builder/1.0 (build-countries.ts)';

/** Boxes that beat the computed ones: the values the scripts had built in (west, south, east, north). */
export const OVERRIDES: Record<string, Partial<Country>> = {
  AU: { bbox: [112, -44, 154.5, -9] },
  NZ: { bbox: [166, -47.5, 179, -34] },
  US: { bbox: [-179.2, 18.9, -66.9, 71.4] }, // states incl. Alaska and Hawaii, without the Aleutians past 180 degrees
  RU: { bbox: [19.6, 41.1, 180, 81.9] }, // without the tip of Chukotka past 180 degrees
};

type Ring = [number, number][];
interface Feature {
  properties: { id: string; name: string; 'iso3166-1:alpha2'?: string[]; urls?: { pbf?: string } };
  geometry: { type: string; coordinates: unknown } | null;
}

/** west, south, east, north of a Polygon / MultiPolygon, rounded outwards to 0.01 degree. */
export function bboxOf(geometry: Feature['geometry']): Country['bbox'] {
  if (!geometry) return null;
  const polys = (geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : []) as Ring[][];
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const poly of polys) for (const ring of poly) for (const [x, y] of ring) {
    w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y);
  }
  if (!Number.isFinite(w)) return null;
  const down = (v: number) => Math.floor(v * 100) / 100;
  const up = (v: number) => Math.ceil(v * 100) / 100;
  return [down(w), down(s), up(e), up(n)];
}

/**
 * The table from the two answers. A code Geofabrik covers by several regions takes the region made for that code
 * alone (fewest codes), then the first; its box and extract come from that region.
 */
export function buildCountries(geofabrik: { features: Feature[] }, wikidata: { results: { bindings: Record<string, { value: string }>[] } }, overrides = OVERRIDES): Record<string, Country> {
  const best = new Map<string, Feature>();
  for (const f of geofabrik.features) {
    for (const cc of f.properties['iso3166-1:alpha2'] ?? []) {
      const code = cc.toUpperCase();
      const have = best.get(code);
      const codes = (x: Feature) => x.properties['iso3166-1:alpha2']?.length ?? 99;
      if (!have || codes(f) < codes(have)) best.set(code, f);
    }
  }
  const items = new Map<string, { q: string; name: string; links: number }>();
  for (const b of wikidata.results.bindings) {
    const code = b.iso?.value?.toUpperCase();
    const q = b.item?.value?.split('/').pop();
    if (!code || !/^[A-Z]{2}$/.test(code) || !q) continue;
    const links = Number(b.links?.value ?? 0);
    const have = items.get(code);
    if (!have || links > have.links) items.set(code, { q, name: b.itemLabel?.value ?? '', links });
  }
  const out: Record<string, Country> = {};
  for (const code of [...new Set([...best.keys(), ...items.keys()])].sort()) {
    const f = best.get(code);
    const item = items.get(code);
    out[code] = {
      name: item?.name || f?.properties.name || code,
      bbox: bboxOf(f?.geometry ?? null),
      wikidata: item?.q ?? null,
      geofabrik: f?.properties.urls?.pbf ?? null,
      ...overrides[code],
    };
  }
  return out;
}

const QUERY = `SELECT ?item ?itemLabel ?iso ?links WHERE {
  ?item wdt:P297 ?iso ; wikibase:sitelinks ?links .
  FILTER NOT EXISTS { ?item wdt:P576 ?dissolved }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}`;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: 'application/sparql-results+json, application/json', 'user-agent': UA }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`${url}: HTTP ${res.status}`); }
  return res.json();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dry = process.argv.includes('--dry-run');
  const geofabrik = (await getJson(GEOFABRIK)) as { features: Feature[] };
  const wikidata = (await getJson(`${SPARQL}?${new URLSearchParams({ query: QUERY, format: 'json' })}`)) as Parameters<typeof buildCountries>[1];
  const table = buildCountries(geofabrik, wikidata);
  const all = Object.values(table);
  console.log(`${all.length} countries: ${all.filter((c) => c.bbox).length} with a box, ${all.filter((c) => c.wikidata).length} with a Wikidata item, ${all.filter((c) => c.geofabrik).length} with a Geofabrik extract`);
  const wide = Object.entries(table).filter(([, c]) => c.bbox && c.bbox[2] - c.bbox[0] > 300).map(([k]) => k);
  if (wide.length) console.log(`boxes spanning the antimeridian (whole longitude range; add an override if it matters): ${wide.join(' ')}`);
  if (dry) console.log('dry run: nothing written');
  else {
    fs.writeFileSync(COUNTRIES_FILE, JSON.stringify(table, null, 1) + '\n');
    console.log(`written ${COUNTRIES_FILE}`);
  }
}
