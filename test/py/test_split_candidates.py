"""Manual check for scripts/split-candidates.py (CI is Node-only):  python3 test/py/test_split_candidates.py
No packages, no network: writes tiny candidate files to a temp folder and runs the script."""
import csv
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts' / 'split-candidates.py'
ROWS = [  # name, website, category
    ('Acme Couriers', 'https://acme.example.com', 'courier_and_delivery_service'),
    ('Express Dance Studio', 'https://dance.example.com', 'dance_studio'),
    ('Express Freight Co', 'https://ef.example.com', 'professional_service'),
    ('Speedy Express', 'https://speedy.example.com', ''),
    ('Harbour Post', 'https://hp.example.com', 'post_office'),
    ('Town Post Shop', 'https://tps.example.com', 'Community and Government > Government Building > Post Office'),
    ('Rescued Courier', 'https://rescued.example.com', 'post_office'),
    ('Quiet Place', 'https://quiet.example.com', 'library'),
    ('No Site Couriers', '', 'courier_and_delivery_service'),
]


def split(*args):
    tmp = tempfile.TemporaryDirectory()
    src = Path(tmp.name) / 'in.csv'
    with open(src, 'w', newline='') as f:
        w = csv.writer(f); w.writerow(['name', 'website', 'category']); w.writerows(ROWS)
    out = Path(tmp.name) / 'split'
    p = subprocess.run([sys.executable, '-I', str(SCRIPT), str(out), str(src), *args], capture_output=True, text=True)
    if p.returncode:
        raise AssertionError(p.stderr or p.stdout)
    lists = {f.stem: [r['name'] for r in csv.DictReader(open(f, newline=''))] for f in out.glob('*.csv')}
    tmp.cleanup()
    return lists, p.stdout


class SplitCandidates(unittest.TestCase):
    def test_without_gate_a_name_match_counts_for_any_category(self):
        lists, _ = split('--list=couriers:courier:express|courier', '--sample=0')
        self.assertIn('Express Dance Studio', lists['couriers'])

    def test_generic_gate_keeps_name_matches_only_for_empty_or_generic_categories(self):
        lists, _ = split('--list=couriers:courier:express|courier', '--name-if-category=generic', '--sample=0')
        self.assertEqual(sorted(lists['couriers']), ['Acme Couriers', 'Express Freight Co', 'Speedy Express'])
        self.assertIn('Rescued Courier', lists['unmatched'])  # post_office is not a generic category
        self.assertIn('Express Dance Studio', lists['unmatched'])

    def test_gate_regex_is_user_defined_too(self):
        lists, _ = split('--list=couriers::express', '--name-if-category=dance', '--sample=0')
        self.assertEqual(sorted(lists['couriers']), ['Express Dance Studio', 'Speedy Express'])

    def test_one_category_regex_fits_both_taxonomies_and_the_raw_spelling(self):
        lists, _ = split('--list=post:post office', '--sample=0')
        self.assertEqual(sorted(lists['post']), ['Harbour Post', 'Rescued Courier', 'Town Post Shop'])
        lists, _ = split('--list=couriers:courier_and_delivery', '--sample=0')
        self.assertEqual(lists['couriers'], ['Acme Couriers'])

    def test_drop_goes_first_and_keep_name_rescues(self):
        lists, out = split('--drop=post office', '--keep-name=rescued', '--list=couriers:courier:courier', '--sample=0')
        self.assertEqual(sorted(lists['couriers']), ['Acme Couriers', 'Rescued Courier'])
        self.assertNotIn('Harbour Post', sum((v for k, v in lists.items() if k != 'dropped'), []))
        self.assertEqual(sorted(lists['dropped']), ['Harbour Post', 'Town Post Shop'])
        self.assertIn('dropped 2,', out)
        self.assertIn('dropped by (see dropped.csv): --drop post office 2', out)

    def test_drop_name_reason_is_the_matched_text(self):
        lists, out = split('--drop-name=dance|quiet', '--list=couriers:courier', '--sample=0')
        self.assertEqual(sorted(lists['dropped']), ['Express Dance Studio', 'Quiet Place'])
        self.assertIn('--drop-name dance 1', out)
        self.assertIn('--drop-name quiet 1', out)

    def test_gate_values_combine_with_generic(self):
        # generic alone keeps Express Freight Co (professional_service) and Speedy Express (no category), not the dance studio
        lists, _ = split('--list=couriers::express', '--name-if-category=generic', '--name-if-category=dance', '--sample=0')
        self.assertEqual(sorted(lists['couriers']), ['Express Dance Studio', 'Express Freight Co', 'Speedy Express'])

    def test_output_file_names_cannot_be_list_names(self):
        with self.assertRaises(AssertionError):
            split('--list=dropped:courier')

    def test_rows_without_website_are_skipped_and_unmatched_reported(self):
        lists, out = split('--list=couriers:courier', '--sample=0')
        self.assertNotIn('No Site Couriers', sum(lists.values(), []))
        self.assertIn('without website 1', out)
        self.assertIn('most common unmatched categories:', out)
        self.assertIn('library 1', out)

    def test_sample_prints_rows_per_list(self):
        _, out = split('--list=couriers:courier', '--sample=1')
        self.assertIn('    Acme Couriers | https://acme.example.com | courier_and_delivery_service', out)


    def test_name_only_matches_are_counted_and_sampled(self):
        lists, out = split('--list=couriers:courier:express|courier', '--sample=5')
        self.assertIn('couriers: 5 (4 only by a name word)', out)
        self.assertIn('    name only: Express Dance Studio | https://dance.example.com | dance_studio', out)
        self.assertIn('    name only: Speedy Express | https://speedy.example.com | (no category)', out)
        self.assertNotIn('name only: Acme Couriers', out, 'a category match is not name-only')

    def test_categories_from_fills_empty_categories_by_site_then_domain(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            plain = d / 'plain.csv'
            with open(plain, 'w', newline='') as f:
                w = csv.writer(f); w.writerow(['name', 'website'])
                w.writerows([('Zoo', 'http://zoo.com.au'), ('Hotel Page', 'https://www.hotel.com.au/rooms/'), ('Hotel Other', 'https://hotel.com.au/spa'),
                             ('Mystery', 'https://mystery.com.au'), ('Pull says cafe', 'https://www.cafe.co.nz/')])
            pull = d / 'pull.csv'
            with open(pull, 'w', newline='') as f:
                w = csv.writer(f); w.writerow(['name', 'website', 'category'])
                w.writerows([('Zoo', 'https://www.zoo.com.au/', 'zoo'), ('Hotel', 'https://hotel.com.au/rooms', 'resort'), ('Hotel', 'https://hotel.com.au/', 'hotel'),
                             ('Cafe', 'https://cafe.co.nz', 'cafe'), ('Blank', 'https://mystery.com.au', '')])
            out = d / 'split'
            p = subprocess.run([sys.executable, '-I', str(SCRIPT), str(out), str(plain), f'--categories-from={pull}',
                                '--list=zoos:^zoo$', '--list=stays:hotel|resort', '--list=food:cafe'], capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)
            got = {f.stem: [(r['name'], r['category']) for r in csv.DictReader(open(f, newline=''))] for f in out.glob('*.csv')}
            self.assertEqual(got['zoos'], [('Zoo', 'zoo')])
            self.assertEqual(got['stays'], [('Hotel Page', 'resort'), ('Hotel Other', 'resort')], 'by site first, then the domain (first category seen)')
            self.assertEqual(got['food'], [('Pull says cafe', 'cafe')])
            self.assertEqual(got['unmatched'], [('Mystery', '')], 'a blank category in a pull fills nothing')
            self.assertIn('--categories-from: filled 3 categories by site, 1 by domain', p.stdout)


if __name__ == '__main__':
    unittest.main()
