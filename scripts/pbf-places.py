"""Filter an OpenStreetMap .pbf (Geofabrik extract) for places with a website that fit --match selectors (same syntax as fetch-osm-places.ts). Needs: pip install osmium.

python3 scripts/pbf-places.py <in.pbf | CC> <out.csv> --match='cuisine~pizza' --match='name~pizz&&amenity~restaurant|fast_food|cafe|bar|pub'

A two-letter country code instead of a file uses the newest extract of that country in data/osm-pbf/ (named as Geofabrik
names it, e.g. new-zealand-261124.osm.pbf); with none there it prints the Geofabrik URL from src/data/countries.json to
download into data/osm-pbf/ first (downloading is left to the owner: a country extract can be several GB).

Writes name,website,category. The category is the value of the place's most specific type tag (the first of CATEGORY_KEYS it
has: `zoo=petting_zoo` gives `petting_zoo`, `tourism=theme_park` gives `theme_park`), so split-candidates.py can sort by it.
Run with plain python3: -I hides a `pip install --user osmium`.
"""
import csv, json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PBF_DIR = ROOT / 'data' / 'osm-pbf'
COUNTRIES_FILE = ROOT / 'src' / 'data' / 'countries.json'

CATEGORY_KEYS = ('zoo', 'tourism', 'leisure', 'shop', 'sport', 'amenity', 'attraction', 'healthcare', 'craft', 'office', 'club')


def category_of(tags):
    for k in CATEGORY_KEYS:
        v = (tags.get(k) or '').strip()
        if v and v not in ('yes', 'no'):
            return v.split(';')[0].strip()
    return ''

def cond(c):
    m = re.match(r'^([A-Za-z0-9_:.-]+)(~|=)(.+)$', c.strip())
    if not m:
        raise SystemExit(f'bad condition {c!r}')
    key, op, val = m.groups()
    if op == '~':
        rx = re.compile(val, re.I)
        return lambda t: key in t and rx.search(t[key]) is not None
    return lambda t: t.get(key) == val

def resolve_source(src, pbf_dir=PBF_DIR, countries_file=COUNTRIES_FILE):
    """(path, None) for a .pbf to read, or (None, message) when a country code has no extract downloaded yet."""
    if not re.fullmatch(r'[A-Za-z]{2}', src):
        return src, None
    try:
        c = json.loads(Path(countries_file).read_text()).get(src.upper())
    except (OSError, ValueError):
        c = None
    url = (c or {}).get('geofabrik')
    if not url:
        return None, f'no Geofabrik extract known for {src.upper()} in {countries_file}; pass a .pbf file'
    stem = url.rsplit('/', 1)[-1].replace('-latest.osm.pbf', '')
    found = sorted(Path(pbf_dir).glob(f'{stem}-*.osm.pbf'), key=lambda p: p.stat().st_mtime) if Path(pbf_dir).is_dir() else []
    if found:
        return str(found[-1]), None
    return None, (f'no {stem} extract in {pbf_dir}. Download it first (check the size with curl -sIL first):\n'
                  f'  curl -L -o {pbf_dir}/{stem}-$(date +%y%m%d).osm.pbf {url}')


def main():
    import osmium
    args = sys.argv[1:]
    matches = [a[len('--match='):] for a in args if a.startswith('--match=')]
    src, out = [a for a in args if not a.startswith('--')]
    src, problem = resolve_source(src)
    if problem:
        raise SystemExit(problem)
    selectors = [[cond(c) for c in m.split('&&')] for m in matches]
    rows = {}
    counts = {'tagged': 0, 'with_website': 0}

    fp = osmium.FileProcessor(src).with_filter(osmium.filter.KeyFilter('website', 'contact:website', 'url'))
    for o in fp:
        t = {x.k: x.v for x in o.tags}
        if not any(all(c(t) for c in sel) for sel in selectors):
            continue
        counts['tagged'] += 1
        w = (t.get('website') or t.get('contact:website') or t.get('url') or '').split(';')[0].strip()
        if not w:
            continue
        counts['with_website'] += 1
        rows.setdefault(((t.get('name') or '') + '|' + w).lower(), (t.get('name') or '', w, category_of(t)))
    with open(out, 'w', newline='') as f:
        wr = csv.writer(f)
        wr.writerow(['name', 'website', 'category'])
        wr.writerows(rows.values())
    print(f"{src}: {counts['tagged']} matching places, {counts['with_website']} with a website, {len(rows)} unique -> {out}")


if __name__ == '__main__':
    main()
