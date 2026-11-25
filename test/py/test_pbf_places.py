"""Manual check for scripts/pbf-places.py (CI is Node-only):  python3 test/py/test_pbf_places.py
No osmium needed: only the tag helpers are tested."""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('pbf_places', Path(__file__).resolve().parents[2] / 'scripts' / 'pbf-places.py')
pbf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pbf)


class CategoryOf(unittest.TestCase):
    def test_most_specific_tag_wins(self):
        self.assertEqual(pbf.category_of({'tourism': 'zoo', 'zoo': 'petting_zoo'}), 'petting_zoo')
        self.assertEqual(pbf.category_of({'tourism': 'theme_park', 'name': 'X'}), 'theme_park')
        self.assertEqual(pbf.category_of({'leisure': 'water_park', 'amenity': 'cafe'}), 'water_park')

    def test_yes_and_lists(self):
        self.assertEqual(pbf.category_of({'shop': 'yes', 'sport': 'karting;golf'}), 'karting')
        self.assertEqual(pbf.category_of({'name': 'Nothing'}), '')


class Cond(unittest.TestCase):
    def test_selectors(self):
        self.assertTrue(pbf.cond('tourism~^zoo$')({'tourism': 'Zoo'}))
        self.assertFalse(pbf.cond('tourism~^zoo$')({'tourism': 'zoo_shop'}))
        self.assertTrue(pbf.cond('shop=duty_free')({'shop': 'duty_free'}))
        self.assertFalse(pbf.cond('shop=duty_free')({}))



class ResolveSource(unittest.TestCase):
    def test_country_code_picks_the_newest_extract_or_says_where_to_get_it(self):
        import json, os, tempfile, time
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            table = d / 'countries.json'
            table.write_text(json.dumps({'NZ': {'geofabrik': 'https://download.geofabrik.de/australia-oceania/new-zealand/new-zealand-latest.osm.pbf'}, 'XX': {'geofabrik': None}}))
            pdir = d / 'osm-pbf'
            path, msg = pbf.resolve_source('nz', pdir, table)
            self.assertIsNone(path)
            self.assertIn('new-zealand-latest.osm.pbf', msg, 'no extract yet: says where to download it')
            pdir.mkdir()
            old, new = pdir / 'new-zealand-250101.osm.pbf', pdir / 'new-zealand-261124.osm.pbf'
            old.write_bytes(b'x'); new.write_bytes(b'x')
            os.utime(old, (time.time() - 100, time.time() - 100))
            self.assertEqual(pbf.resolve_source('NZ', pdir, table), (str(new), None), 'the newest extract')
            self.assertIsNone(pbf.resolve_source('XX', pdir, table)[0], 'no extract known')
            self.assertEqual(pbf.resolve_source('some/file.osm.pbf', pdir, table), ('some/file.osm.pbf', None), 'a path is used as given')


if __name__ == '__main__':
    unittest.main()
