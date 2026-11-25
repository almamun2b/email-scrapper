"""Move chain rows of just-written new lists into a chains list: rows on a domain already in a chains list of the folder, or on
a domain with 3+ rows in that file. Several shops files of one batch can be given at once. Never moved: hosting platforms
(src/data/hosting-domains.txt, many unrelated sites) and platforms in src/data/blocked-domains.txt (a directory or booking site
is not a chain; validate-lists.ts flags its rows). Each chain domain is printed with its rows and distinct names: many names
on one domain can also be a directory nobody listed yet; check it and add it to blocked-domains.txt.

python3 -I scripts/split-chains.py <category dir> <shops file> <chains list base, e.g. pizza-chains> <cc> [<more shops files>...]

Where the chain rows go, the same rule as new-list.ts (one unscraped file per list):
  - no <base>.<cc>.csv / <base>-N.<cc>.csv in the folder yet -> <base>.<cc>.csv
  - the newest chains file (the unnumbered one counts as 1) has no output in results/emails/<category>/ yet -> appended to it
  - otherwise (the newest one is scraped) -> the next number
The shops files are rewritten without the chain rows. Lists that are already scraped should not be given as shops files.
"""
import csv, re, collections, os, sys
if len(sys.argv) < 5:
    sys.exit(__doc__)
d, first, base, cc = sys.argv[1:5]
shops_files = [first] + sys.argv[5:]
# Check everything before any file is touched: a wrong argument order used to rewrite the first shops files and then crash,
# losing the chain rows it had already taken out of them.
problems = []
if not os.path.isdir(d):
    problems.append(f'category dir {d!r} is not a folder')
if base.endswith('.csv') or '/' in base:
    problems.append(f'chains list base {base!r} must be a bare name like pizza-chains (no folder, no .csv)')
if not re.fullmatch(r'[a-z]{2}', cc):
    problems.append(f'country {cc!r} must be a two-letter code like au')
for s in shops_files:
    if not os.path.isfile(s):
        problems.append(f'shops file {s!r} does not exist')
    elif os.path.isdir(d) and os.path.realpath(os.path.dirname(os.path.abspath(s))) != os.path.realpath(d):
        problems.append(f'shops file {s!r} is not in {d!r}')
if problems:
    sys.exit('\n'.join(problems) + '\n\n' + __doc__)
DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'data')
def domains(name):
    with open(os.path.join(DATA, name)) as f:
        return {l.split('#')[0].strip().lower() for l in f} - {''}
PLATFORMS = domains('hosting-domains.txt') | domains('blocked-domains.txt')
def dom(u):
    h = re.sub(r'^https?://(www\.)?', '', u).split('/')[0].lower(); p = h.split('.')
    return '.'.join(p[-3:] if len(p) > 2 and p[-2] in ('com', 'co', 'org', 'net') else p[-2:])
pat = re.compile(rf'{re.escape(base)}(?:-(\d+))?\.{re.escape(cc)}\.csv')
existing = sorted(((int(m.group(1) or 1), f) for f in os.listdir(d) if (m := pat.fullmatch(f))))
chain_doms = {dom(r['website']) for _, f in existing for r in csv.DictReader(open(os.path.join(d, f)))}
results = os.environ.get('SCRAPER_RESULTS_DIR') or os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'results')
scraped = lambda f: os.path.exists(os.path.join(results, 'emails', os.path.basename(os.path.normpath(d)), f))
if not existing:
    out = f'{base}.{cc}.csv'
elif not scraped(existing[-1][1]):
    out = existing[-1][1]
else:
    out = f'{base}-{existing[-1][0] + 1}.{cc}.csv'
out = os.path.join(d, out)

moved = []
names_of = collections.defaultdict(set)
plans = []  # (shops file, kept rows, chain row count): files are rewritten only after the chains file is written
for shops in shops_files:
    rows = list(csv.DictReader(open(shops)))
    cnt = collections.Counter(dom(r['website']) for r in rows)
    is_chain = [dom(r['website']) not in PLATFORMS and (dom(r['website']) in chain_doms or cnt[dom(r['website'])] >= 3) for r in rows]
    keep = [r for r, c in zip(rows, is_chain) if not c]
    chain = [r for r, c in zip(rows, is_chain) if c]
    chain_doms |= {dom(r['website']) for r in chain}  # a chain found in one file also catches its rows in the next
    plans.append((shops, keep, len(chain)))
    moved += chain
    for r in chain:
        names_of[dom(r['website'])].add((r.get('name') or '').strip().lower())
if moved:
    new = not os.path.exists(out)
    old = b'' if new else open(out, 'rb').read()
    eol = '\r\n' if new or b'\r\n' in old else '\n'  # appended rows keep the file's own line ending
    with open(out, 'a', newline='') as f:
        if old and not old.endswith(b'\n'): f.write(eol)
        w = csv.DictWriter(f, fieldnames=['name', 'website'], extrasaction='ignore', lineterminator=eol)
        if new: w.writeheader()
        w.writerows(moved)
for shops, keep, n in plans:
    if n:
        with open(shops, 'w', newline='') as f:
            w = csv.DictWriter(f, fieldnames=['name', 'website'], extrasaction='ignore'); w.writeheader(); w.writerows(keep)
    print(f'{shops}: {len(keep)} shops, {n} chain rows')
if moved:
    rows_of = collections.Counter(dom(r['website']) for r in moved)
    print('chain domains (rows/names; many names on few rows can be a directory):')
    print('  ' + ', '.join(f'{d} {n}/{len(names_of[d])}' for d, n in rows_of.most_common(30)) + (f', … {len(rows_of) - 30} more' if len(rows_of) > 30 else ''))
print(f'{out}: {len(moved)} chain rows {"added" if moved else "(nothing to move, not written)"}')
