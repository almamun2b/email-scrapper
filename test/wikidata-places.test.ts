import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQuery, parseBindings } from '../scripts/wikidata-places.js';

const b = (item: string, label: string, website?: string, place?: string, cls = 'zoo') => ({
  item: { value: `http://www.wikidata.org/entity/${item}` },
  itemLabel: { value: label },
  classLabel: { value: cls },
  ...(website ? { website: { value: website } } : {}),
  ...(place ? { placeLabel: { value: place } } : {}),
});

test('buildQuery: class, subclasses, country, website; rejects non-ids', () => {
  const q = buildQuery('Q43501', 'Q664');
  assert.match(q, /BIND\(wd:Q43501 AS \?class\)/);
  assert.match(q, /wdt:P31\/wdt:P279\* \?class/);
  assert.match(q, /wdt:P17 wd:Q664/);
  assert.match(q, /wdt:P856 \?website/);
  assert.match(q, /P576/);
  assert.throws(() => buildQuery('zoo', 'Q664'));
  assert.throws(() => buildQuery('Q1 } DELETE', 'Q664'));
});

test('parseBindings: one row per item and website, QID labels blanked, name filter', () => {
  const json = {
    results: {
      bindings: [
        b('Q1', 'Auckland Zoo', 'https://www.aucklandzoo.co.nz/', 'Auckland'),
        b('Q1', 'Auckland Zoo', 'https://www.aucklandzoo.co.nz/', 'Western Springs'), // second P131: dropped
        b('Q2', 'Q2', 'https://example.nz', 'Q99'), // no English label
        b('Q3', 'Orana Wildlife Park', 'ftp://bad.example'), // not http(s)
        b('Q4', 'No Site Zoo'), // no website
      ],
    },
  };
  assert.deepEqual(parseBindings(json), [
    { name: 'Auckland Zoo', website: 'https://www.aucklandzoo.co.nz/', category: 'zoo', locality: 'Auckland' },
    { name: '', website: 'https://example.nz', category: 'zoo', locality: '' },
  ]);
  assert.deepEqual(parseBindings(json, /zoo/i).map((r) => r.name), ['Auckland Zoo']);
  assert.deepEqual(parseBindings({}), []);
});
