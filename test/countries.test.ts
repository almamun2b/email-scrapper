import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bboxOf, buildCountries, OVERRIDES } from '../scripts/build-countries.js';
import { country, unknownCountry } from '../src/countries.js';

test('countries table: AU/NZ keep the boxes the scripts had built in; any code resolves; unknown is undefined', () => {
  assert.deepEqual(country('au')?.bbox, [112, -44, 154.5, -9]);
  assert.deepEqual(country('NZ')?.bbox, [166, -47.5, 179, -34]);
  assert.equal(country('au')?.wikidata, 'Q408');
  assert.equal(country('nz')?.wikidata, 'Q664');
  const ca = country('ca');
  assert.ok(ca?.bbox && ca.wikidata && ca.geofabrik, 'a country that is not AU/NZ has a box, an item and an extract');
  assert.equal(country('zz'), undefined);
  assert.match(unknownCountry('zz', 'box'), /--bbox/);
  assert.match(unknownCountry('zz', 'Wikidata id'), /--country=Q/);
});

test('bboxOf: Polygon and MultiPolygon, rounded outwards; no shape gives null', () => {
  assert.deepEqual(bboxOf({ type: 'Polygon', coordinates: [[[10.123, 20.987], [11.001, 21.5], [10.5, 20.991]]] }), [10.12, 20.98, 11.01, 21.5]);
  assert.deepEqual(bboxOf({ type: 'MultiPolygon', coordinates: [[[[1, 1], [2, 2]]], [[[-3, 5], [0, 6]]]] }), [-3, 1, 2, 6]);
  assert.equal(bboxOf(null), null);
  assert.equal(bboxOf({ type: 'Point', coordinates: [1, 2] }), null);
});

test('buildCountries: a code takes the region made for it alone and the most-linked Wikidata item; overrides win', () => {
  const sq = (x: number, y: number) => ({ type: 'Polygon', coordinates: [[[x, y], [x + 1, y + 1]]] });
  const geofabrik = { features: [
    { properties: { id: 'combo', name: 'Malaysia, Singapore, and Brunei', 'iso3166-1:alpha2': ['MY', 'SG', 'BN'], urls: { pbf: 'https://x/combo-latest.osm.pbf' } }, geometry: sq(100, 0) },
    { properties: { id: 'malaysia', name: 'Malaysia', 'iso3166-1:alpha2': ['MY'], urls: { pbf: 'https://x/malaysia-latest.osm.pbf' } }, geometry: sq(101, 1) },
    { properties: { id: 'aus', name: 'Australia', 'iso3166-1:alpha2': ['AU'], urls: { pbf: 'https://x/australia-latest.osm.pbf' } }, geometry: sq(0, 0) },
  ] };
  const b = (q: string, iso: string, label: string, links: number) => ({ item: { value: `http://www.wikidata.org/entity/${q}` }, iso: { value: iso }, itemLabel: { value: label }, links: { value: String(links) } });
  const wikidata = { results: { bindings: [b('Q833', 'MY', 'Malaysia', 300), b('Q999', 'MY', 'Malaya', 20), b('Q334', 'SG', 'Singapore', 280), b('Q408', 'AU', 'Australia', 400), b('Q1', 'bad', 'x', 1)] } };
  const t = buildCountries(geofabrik, wikidata, OVERRIDES);
  assert.deepEqual(t.MY, { name: 'Malaysia', bbox: [101, 1, 102, 2], wikidata: 'Q833', geofabrik: 'https://x/malaysia-latest.osm.pbf' });
  assert.equal(t.SG.geofabrik, 'https://x/combo-latest.osm.pbf', 'only the shared region covers SG');
  assert.equal(t.BN.wikidata, null, 'no item for BN in this answer');
  assert.deepEqual(t.AU.bbox, [112, -44, 154.5, -9], 'override');
  assert.deepEqual(Object.keys(t), ['AU', 'BN', 'MY', 'SG']);
});
