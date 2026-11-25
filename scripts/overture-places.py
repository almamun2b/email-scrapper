"""Businesses of any sector in any country from the public Overture Maps places parquet (needs: pip install duckdb; run with plain
python3, not -I, which hides a --user install).

  python3 scripts/overture-places.py extract AU,NZ [--release=latest|2026-11-18.0] [--refresh] [--bbox=...]
  python3 scripts/overture-places.py <CC> <out.csv> --category=<regex> [--category=<regex> ...] [--name=<regex>]
                                     [--include-no-website] [--bbox=west,south,east,north] [--release=...] [--remote]
  python3 scripts/overture-places.py <CC> --list-categories=<regex> [--bbox=...] [--release=...] [--remote]

Without a local copy every call scans the remote parquet on S3: about 10-15 min per country when a bbox is known (from
src/data/countries.json for any country code; --bbox overrides it). `extract` copies the countries once per release into the local, git-ignored cache
data/overture/release=<release>/<CC>.parquet (one remote scan for several countries); after that --list-categories and
queries for those countries read the cache and take seconds, with no network. `--release=latest` then means the newest
release in the cache; `--remote` forces the S3 scan (and the newest remote release).

--category   regex (case-insensitive) matched against taxonomy.primary and its hierarchy; a place fits if any --category or --name fits
--name       regex matched against the business name (e.g. 'pizz'); combine with --category for places labelled differently
--list-categories=<regex>  print the taxonomy values that match the regex (case-insensitive; a plain word, or 'motel|hostel'),
             with place counts, to choose --category values
--include-no-website  keep places without a website too (website column empty), e.g. as input for web search
--bbox       west,south,east,north; with extract or a remote scan it limits the scan (needed for countries without a
             built-in box), on the cache it picks a sub-region of the country
--refresh    extract again even if the country is already in the cache for that release
Closed places are always dropped. Output columns: name,website,category,locality.

Examples:
  python3 scripts/overture-places.py extract AU,NZ
  python3 scripts/overture-places.py AU --list-categories='tire|tyre'
  python3 scripts/overture-places.py AU /tmp/cand/tyres.au.csv --category='tire'
  python3 scripts/overture-places.py CA /tmp/cand/dentists.ca.csv --category='dentist' --bbox=-141,41.6,-52,83.2
"""
import json, re, shutil, sys, urllib.request
from pathlib import Path

import duckdb

COUNTRIES_FILE = Path(__file__).resolve().parents[1] / 'src' / 'data' / 'countries.json'


def load_boxes(file=COUNTRIES_FILE):
    """Country code -> (west, south, east, north) from src/data/countries.json (scripts/build-countries.ts)."""
    try:
        table = json.loads(Path(file).read_text())
    except (OSError, ValueError):
        return {}
    return {cc: tuple(c['bbox']) for cc, c in table.items() if c.get('bbox')}


BBOX = load_boxes()
CACHE = Path(__file__).resolve().parents[1] / 'data' / 'overture'
CAT_EXPR = "array_to_string(list_append(taxonomy.hierarchy, taxonomy.primary), '|')"
esc = lambda s: s.replace("'", "''")


def remote_release(wanted):
    if wanted != 'latest':
        return wanted
    xml = urllib.request.urlopen('https://overturemaps-us-west-2.s3.amazonaws.com/?list-type=2&prefix=release/&delimiter=/', timeout=30).read().decode()
    return max(re.findall(r'<Prefix>release/([^/]+)/</Prefix>', xml))


def cache_file(cache, release, cc):
    return cache / f'release={release}' / f'{cc}.parquet'


def local_release(cache, cc, wanted):
    """The pinned release if the cache holds the country for it, else (for latest) the newest cached one; None if none."""
    if wanted != 'latest':
        return wanted if cache_file(cache, wanted, cc).exists() else None
    found = sorted((p.name[len('release='):] for p in cache.glob('release=*') if cache_file(cache, p.name[len('release='):], cc).exists()), reverse=True)
    return found[0] if found else None


def bbox_of(text):
    try:
        b = tuple(float(v) for v in text.split(','))
    except ValueError:
        b = ()
    if len(b) != 4:
        sys.exit('--bbox needs west,south,east,north as four numbers')
    return b


def connect_remote():
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2'; SET threads=4;")
    return con


def remote_src(release):
    return f"read_parquet('s3://overturemaps-us-west-2/release/{release}/theme=places/type=place/*', hive_partitioning=1)"


def remote_where(cc, bbox):
    where = [f"addresses[1].country = '{esc(cc)}'", "coalesce(operating_status, 'open') <> 'closed'"]
    if bbox:
        where.append(f'bbox.xmin >= {bbox[0]} AND bbox.ymin >= {bbox[1]} AND bbox.xmax <= {bbox[2]} AND bbox.ymax <= {bbox[3]}')
    else:
        print(f'no built-in bbox for {cc}: scanning the whole planet (slow); pass --bbox=west,south,east,north', file=sys.stderr)
    return where


def extract(codes, release, refresh, bbox, cache):
    release = remote_release(release)
    print('Overture release', release, file=sys.stderr)
    todo = [c for c in codes if refresh or not cache_file(cache, release, c).exists()]
    if not todo:
        print(f'{",".join(codes)} already in {cache}/release={release} (use --refresh to extract again)')
        return
    parts = ['(' + ' AND '.join(remote_where(c, bbox or BBOX.get(c))) + ')' for c in todo]
    dest = cache / f'release={release}'
    dest.mkdir(parents=True, exist_ok=True)
    tmp = dest / '.partial.parquet'
    con = connect_remote()
    con.execute(f"""
    COPY (
      SELECT addresses[1].country AS country, names.primary AS name, websites[1] AS website, taxonomy.primary AS category,
             {CAT_EXPR} AS cats, addresses[1].locality AS locality, bbox.xmin AS x, bbox.ymin AS y
      FROM {remote_src(release)}
      WHERE {' OR '.join(parts)}
    ) TO '{esc(str(tmp))}' (FORMAT PARQUET);
    """)
    for c in todo:
        out = cache_file(cache, release, c)
        con.execute(f"COPY (SELECT * EXCLUDE (country) FROM read_parquet('{esc(str(tmp))}') WHERE country = '{esc(c)}') TO '{esc(str(out))}' (FORMAT PARQUET)")
        n = con.execute(f"SELECT count(*), count(website) FROM read_parquet('{esc(str(out))}')").fetchone()
        print(f'{c}: {n[0]} places, {n[1]} with website -> {out}')
    tmp.unlink()


def source(cc, release, bbox, remote, cache):
    """(connection, FROM expression, WHERE list, category expression, name expression, website expression, ...)."""
    rel = None if remote else local_release(cache, cc, release)
    if rel:
        print('Overture release', rel, '(local cache)', file=sys.stderr)
        where = [f'x >= {bbox[0]} AND y >= {bbox[1]} AND x <= {bbox[2]} AND y <= {bbox[3]}'] if bbox else []
        return (duckdb.connect(), f"read_parquet('{esc(str(cache_file(cache, rel, cc)))}')", where, 'cats', 'category', 'name', 'website', 'locality')
    rel = remote_release(release)
    print('Overture release', rel, file=sys.stderr)
    return (connect_remote(), remote_src(rel), remote_where(cc, bbox or BBOX.get(cc)), CAT_EXPR, 'taxonomy.primary', 'names.primary',
            'websites[1]', 'addresses[1].locality')


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    flags = [a for a in args if a.startswith('--')]
    pos = [a for a in args if not a.startswith('--')]
    opt = lambda name: [f[len(name) + 1:] for f in flags if f.startswith(name + '=')]
    cache = Path(opt('--cache-dir')[0]) if opt('--cache-dir') else CACHE
    release = (opt('--release') or ['latest'])[0]
    bbox = bbox_of(opt('--bbox')[0]) if opt('--bbox') else None
    if '--help' in flags or not pos:
        sys.exit(__doc__)
    if pos[0] == 'extract':
        if len(pos) != 2:
            sys.exit(__doc__)
        return extract([c.strip().upper() for c in pos[1].split(',') if c.strip()], release, '--refresh' in flags, bbox, cache)
    if not (len(pos) == 2 or opt('--list-categories')):
        sys.exit(__doc__)
    cc = pos[0].upper()
    out = pos[1] if len(pos) > 1 else None
    con, src, where, cats, cat, name, site, loc = source(cc, release, bbox, '--remote' in flags, cache)

    if opt('--list-categories'):
        kw = opt('--list-categories')[0]
        cond = ' AND '.join([*where, f"regexp_matches({cats}, '{esc(kw)}', 'i')"])
        rows = con.execute(f"SELECT {cat}, count(*) AS places, count({site}) AS with_website FROM {src} WHERE {cond} GROUP BY 1 ORDER BY 2 DESC").fetchall()
        if not rows:
            print(f'no taxonomy values match {kw!r}')
        for r in rows:
            print(f'{r[0]}\t{r[1]} places\t{r[2]} with website')
        return

    fits = [f"regexp_matches({cats}, '{esc(c)}', 'i')" for c in opt('--category')] + [f"regexp_matches({name}, '{esc(n)}', 'i')" for n in opt('--name')]
    if not fits:
        sys.exit('give at least one --category or --name')
    where = [*where, '(' + ' OR '.join(fits) + ')']
    if '--include-no-website' not in flags:
        where.append(f'{site} IS NOT NULL')
    con.execute(f"""
    COPY (
      SELECT {name} AS name, {site} AS website, {cat} AS category, {loc} AS locality
      FROM {src}
      WHERE {' AND '.join(where)}
    ) TO '{esc(out)}' (FORMAT CSV, HEADER);
    """)
    n = con.execute(f"select count(*) from read_csv('{esc(out)}')").fetchone()[0]
    print(f'{n} places -> {out}', file=sys.stderr)
    print(con.execute(f"select category, count(*) from read_csv('{esc(out)}') group by 1 order by 2 desc limit 15").fetchall())


if __name__ == '__main__':
    main()
