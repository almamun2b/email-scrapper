"""Manual check for scripts/split-chains.py (CI is Node-only):  python3 test/py/test_split_chains.py
No packages, no network: a temp category folder and results folder (SCRAPER_RESULTS_DIR)."""
import csv
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts' / 'split-chains.py'


def write(path, rows):
    with open(path, 'w', newline='') as f:
        w = csv.writer(f); w.writerow(['name', 'website']); w.writerows(rows)


def read(path):
    with open(path, newline='') as f:
        return [r['website'] for r in csv.DictReader(f)]


class SplitChains(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / 'freight-au'
        self.dir.mkdir()
        self.shops = self.dir / 'couriers.au.csv'
        write(self.shops, [
            ('Acme Couriers Sydney', 'https://acme.com.au/sydney'), ('Acme Couriers Perth', 'https://acme.com.au/perth'),
            ('Acme Couriers Hobart', 'https://www.acme.com.au/hobart'),
            ('A', 'https://a.wixsite.com/a'), ('B', 'https://b.wixsite.com/b'), ('C', 'https://c.wixsite.com/c'),  # hosting
            ('X', 'https://www.yelp.com/x'), ('Y', 'https://www.yelp.com/y'), ('Z', 'https://www.yelp.com/z'),  # blocked directory
            ('Solo Freight', 'https://solo.com.au'),
        ])

    def tearDown(self):
        self.tmp.cleanup()

    def run_split(self):
        env = {**os.environ, 'SCRAPER_RESULTS_DIR': str(Path(self.tmp.name) / 'results')}
        p = subprocess.run([sys.executable, '-I', str(SCRIPT), str(self.dir), str(self.shops), 'freight-chains', 'au'],
                           capture_output=True, text=True, env=env)
        self.assertEqual(p.returncode, 0, p.stderr)
        return p.stdout

    def test_moves_chains_but_not_hosting_or_blocked_platforms(self):
        out = self.run_split()
        self.assertEqual(sorted(read(self.dir / 'freight-chains.au.csv')),
                         ['https://acme.com.au/perth', 'https://acme.com.au/sydney', 'https://www.acme.com.au/hobart'])
        kept = read(self.shops)
        self.assertIn('https://a.wixsite.com/a', kept)
        self.assertIn('https://www.yelp.com/x', kept)
        self.assertIn('acme.com.au 3/3', out)

    def test_second_batch_appends_to_the_unscraped_numbered_file(self):
        write(self.dir / 'freight-chains.au.csv', [('Old', 'https://old.com.au')])
        self.run_split()
        self.assertTrue((self.dir / 'freight-chains-2.au.csv').exists())
        write(self.shops, [('Acme Couriers Darwin', 'https://acme.com.au/darwin')])  # known chain domain, one row
        self.run_split()
        self.assertIn('https://acme.com.au/darwin', read(self.dir / 'freight-chains-2.au.csv'))

    def test_wrong_argument_order_changes_nothing(self):
        # <dir> <file> <file> <base> <cc>: the base lands in the cc slot and the cc check fails before any file is written
        other = self.dir / 'removalists.au.csv'
        write(other, [('Acme Removals Sydney', 'https://acme.com.au/rs'), ('Acme Removals Perth', 'https://acme.com.au/rp'),
                      ('Acme Removals Hobart', 'https://acme.com.au/rh')])
        before = {p.name: p.read_bytes() for p in self.dir.iterdir()}
        env = {**os.environ, 'SCRAPER_RESULTS_DIR': str(Path(self.tmp.name) / 'results')}
        p = subprocess.run([sys.executable, '-I', str(SCRIPT), str(self.dir), str(self.shops), str(other), 'freight-chains', 'au'],
                           capture_output=True, text=True, env=env)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn('must be', p.stderr)
        self.assertEqual({p.name: p.read_bytes() for p in self.dir.iterdir()}, before)


if __name__ == '__main__':
    unittest.main()
