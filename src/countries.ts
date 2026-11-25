import fs from 'node:fs';
import path from 'node:path';

/** One country of src/data/countries.json (built by scripts/build-countries.ts). */
export interface Country {
  name: string;
  /** west, south, east, north in degrees; null when no source had a shape for it. */
  bbox: [number, number, number, number] | null;
  /** The country's Wikidata item (Q…), or null. */
  wikidata: string | null;
  /** Geofabrik's latest .osm.pbf extract for the country, or null. */
  geofabrik: string | null;
}

export const COUNTRIES_FILE = path.join(import.meta.dirname, 'data', 'countries.json');

let table: Record<string, Country> | undefined;

/** The whole table, keyed by ISO 3166-1 alpha-2 code in upper case. */
export function countries(file = COUNTRIES_FILE): Record<string, Country> {
  if (file !== COUNTRIES_FILE) return JSON.parse(fs.readFileSync(file, 'utf8'));
  table ??= fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  return table!;
}

/** The country for a two-letter code (any case), or undefined. */
export function country(cc: string, file = COUNTRIES_FILE): Country | undefined {
  return countries(file)[cc.trim().toUpperCase()];
}

/** The error text when a code is not in the table: names the table and how to get past it. */
export function unknownCountry(cc: string, needs: string): string {
  return `country "${cc}" is not in src/data/countries.json (or has no ${needs}); pass ${needs === 'Wikidata id' ? '--country=Q…' : '--bbox=…'}, or rebuild the table with npx tsx scripts/build-countries.ts`;
}
