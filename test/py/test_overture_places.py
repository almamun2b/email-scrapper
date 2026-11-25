"""Manual check for scripts/overture-places.py (CI is Node-only):  python3 test/py/test_overture_places.py
Needs: pip install duckdb. No network: a tiny parquet in Overture's nested schema stands in for the S3 release."""
import csv
import importlib.util
import io
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import duckdb

SPEC = importlib.util.spec_from_file_location('ov', Path(__file__).resolve().parents[2] / 'scripts' / 'overture-places.py')
ov = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ov)

# name, website, primary, hierarchy, country, locality, status, lon, lat
PLACES = [
    ('Harbour Freight Forwarders', 'https://hff.example.com.au', 'freight_forwarding_agency', ['business', 'freight_forwarding_agency'], 'AU', 'Sydney', 'open', 151.2, -33.9),
    ('Perth Cargo', 'https://pc.example.com.au', 'freight_and_cargo_service', ['business', 'freight_and_cargo_service'], 'AU', 'Perth', None, 115.9, -31.9),
    ('Closed Cargo', 'https://cc.example.com.au', 'freight_and_cargo_service', ['business', 'freight_and_cargo_service'], 'AU', 'Perth', 'closed', 115.9, -31.9),
    ('No Site Cargo', None, 'freight_and_cargo_service', ['business', 'freight_and_cargo_service'], 'AU', 'Perth', 'open', 115.8, -31.8),
    ('Freightways Cafe', 'https://fc.example.com.au', 'cafe', ['eat_and_drink', 'cafe'], 'AU', 'Sydney', 'open', 151.1, -33.8),
    ('Auckland Couriers', 'https://ac.example.co.nz', 'courier_and_delivery_service', ['business', 'courier_and_delivery_service'], 'NZ', 'Auckland', 'open', 174.7, -36.8),
]
RELEASE = '2026-01-01.0'


def fake_release(path):
    con = duckdb.connect()
    con.execute("""CREATE TABLE t(names STRUCT("primary" VARCHAR), websites VARCHAR[], taxonomy STRUCT("primary" VARCHAR, hierarchy VARCHAR[]),
                   addresses STRUCT(country VARCHAR, locality VARCHAR)[], operating_status VARCHAR,
                   bbox STRUCT(xmin DOUBLE, ymin DOUBLE, xmax DOUBLE, ymax DOUBLE))""")
    for name, site, prim, hier, cc, loc, status, x, y in PLACES:
        con.execute('INSERT INTO t VALUES ({"primary": ?}, ?, {"primary": ?, hierarchy: ?}, [{country: ?, locality: ?}], ?, {xmin: ?, ymin: ?, xmax: ?, ymax: ?})',
                    [name, [site] if site else [], prim, hier, cc, loc, status, x, y, x, y])
    con.execute(f"COPY t TO '{path}' (FORMAT PARQUET)")


def run(*args):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        ov.main(list(args))
    return out.getvalue(), err.getvalue()


def names(path):
    with open(path, newline='') as f:
        return sorted(r['name'] for r in csv.DictReader(f))


class OverturePlaces(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.remote = root / 'remote.parquet'
        fake_release(self.remote)
        self.cache = root / 'cache'
        self.out = root / 'out.csv'
        self.saved = ov.connect_remote, ov.remote_src, ov.remote_release
        self.remote_calls = 0

        def src(_release):
            self.remote_calls += 1
            return f"read_parquet('{self.remote}')"
        ov.connect_remote, ov.remote_src = duckdb.connect, src
        ov.remote_release = lambda r: RELEASE if r == 'latest' else r

    def tearDown(self):
        ov.connect_remote, ov.remote_src, ov.remote_release = self.saved
        self.tmp.cleanup()

    def extract(self, *extra):
        return run('extract', 'AU,NZ', f'--cache-dir={self.cache}', *extra)

    def test_extract_writes_one_file_per_country_without_closed_places(self):
        text, _ = self.extract()
        self.assertIn('AU: 4 places, 3 with website', text)
        self.assertIn('NZ: 1 places, 1 with website', text)
        self.assertTrue((self.cache / f'release={RELEASE}' / 'AU.parquet').exists())
        self.assertFalse((self.cache / f'release={RELEASE}' / '.partial.parquet').exists())

    def test_extract_again_is_a_no_op_unless_refresh(self):
        self.extract()
        calls = self.remote_calls
        text, _ = self.extract()
        self.assertIn('already in', text)
        self.assertEqual(self.remote_calls, calls)
        self.extract('--refresh')
        self.assertGreater(self.remote_calls, calls)

    def test_query_reads_the_cache_and_matches_the_remote_result(self):
        run('AU', str(self.out), '--category=freight', f'--cache-dir={self.cache}')  # no cache yet: remote scan
        remote = names(self.out)
        self.extract()
        calls = self.remote_calls
        _, err = run('AU', str(self.out), '--category=freight', f'--cache-dir={self.cache}')
        self.assertIn('(local cache)', err)
        self.assertEqual(self.remote_calls, calls)
        self.assertEqual(names(self.out), remote)
        self.assertEqual(remote, ['Harbour Freight Forwarders', 'Perth Cargo'])

    def test_cache_query_name_bbox_and_no_website(self):
        self.extract()
        run('AU', str(self.out), '--name=freight', f'--cache-dir={self.cache}')
        self.assertEqual(names(self.out), ['Freightways Cafe', 'Harbour Freight Forwarders'])
        run('AU', str(self.out), '--category=freight', '--bbox=115,-32.5,116.5,-31', '--include-no-website', f'--cache-dir={self.cache}')
        self.assertEqual(names(self.out), ['No Site Cargo', 'Perth Cargo'])

    def test_list_categories_from_cache(self):
        self.extract()
        text, err = run('AU', '--list-categories=freight|cargo', f'--cache-dir={self.cache}')
        self.assertIn('(local cache)', err)
        self.assertIn('freight_and_cargo_service\t2 places\t1 with website', text)
        self.assertIn('freight_forwarding_agency\t1 places\t1 with website', text)

    def test_remote_flag_and_missing_pinned_release_skip_the_cache(self):
        self.extract()
        _, err = run('AU', '--list-categories=freight', f'--cache-dir={self.cache}', '--remote')
        self.assertNotIn('local cache', err)
        _, err = run('AU', '--list-categories=freight', f'--cache-dir={self.cache}', '--release=2025-01-01.0')
        self.assertNotIn('local cache', err)



class CountryBoxes(unittest.TestCase):
    def test_boxes_come_from_the_country_table(self):
        self.assertEqual(ov.BBOX['AU'], (112, -44, 154.5, -9), 'the hand-tuned AU box is kept')
        self.assertEqual(ov.BBOX['NZ'], (166, -47.5, 179, -34))
        self.assertIn('CA', ov.BBOX, 'any country with a shape has a box')

    def test_missing_or_broken_table_gives_no_boxes(self):
        with tempfile.TemporaryDirectory() as d:
            bad = Path(d) / 'countries.json'
            bad.write_text('{not json')
            self.assertEqual(ov.load_boxes(bad), {})
            self.assertEqual(ov.load_boxes(Path(d) / 'missing.json'), {})
            bad.write_text('{"XX": {"bbox": null}, "YY": {"bbox": [1, 2, 3, 4]}}')
            self.assertEqual(ov.load_boxes(bad), {'YY': (1, 2, 3, 4)})

if __name__ == '__main__':
    unittest.main()
