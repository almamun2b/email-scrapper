"""Split one or more candidate files (from overture-places.py, fsq-places.py or fetch-osm-places.ts: name,website,category,...)
into several lists by rules, for any sector, before scripts/new-list.ts. Plain python3, no extra packages.

  python3 -I scripts/split-candidates.py <out-dir> <in.csv>... --list='<list>:<category regex>[:<name regex>]' ...
                                         [--drop='<category regex>'] [--drop-name='<name regex>'] [--keep-name='<name regex>']
                                         [--name-if-category=<regex>|generic] [--sample=N]

Rules are tried in the order given and the first that fits wins. A row fits a --list rule when its category matches the
category regex or its name matches the name regex (either part may be empty: 'repair::phone repair|screen' is name-only).
All regexes are Python regexes, case-insensitive. Before any rule, a row is dropped when its category matches a --drop or
its name a --drop-name, unless its name matches a --keep-name (to rescue, e.g., places the category got wrong).
A category regex is tried on the category as written and with `_` read as a space, so 'post office' fits Overture's
`post_office` and Foursquare's `Post Office`, and 'phone_store' still fits Overture's own spelling.

--name-if-category=<regex>  a row that fits a rule only by its name counts only when its category is empty or matches
    this regex; a category match always counts. `generic` is a built-in regex for the catch-all labels of Overture and
    Foursquare (professional service, b2b service, business and professional services, office, business service, travel
    and transportation, ...). Use it whenever a name word is broad ('express', 'custom', 'removal', 'forward'): without
    it a dance studio called "Express" lands in a couriers list. Give it more than once to widen the gate; the values are
    OR-combined and `generic` can be one of them (`--name-if-category=generic --name-if-category='b2b.cleaning'`).
--sample=N  print N random rows per list next to its count (default 3, 0 = none), for a quick spot-check, and up to N of
    the rows that came in only by a name word (with their category): that is where noise comes from ("Zoo Advertising |
    professional_service" in a zoos list), so read those first and add --drop / --drop-name rules.
--categories-from=<csv>  (repeatable) fill an empty category from other candidate files that have one, by host + path, else
    by domain: re-sorts an existing plain name,website list into typed lists with the same --list rules (pass the list as
    the input and the Overture / Foursquare / OSM / Wikidata pulls of the same places here). Rows still without a category
    match by name only, or go to unmatched.csv.
Rows without a website are skipped. Writes <out-dir>/<list>.csv (name,website,category) per list that got rows and
<out-dir>/unmatched.csv (rows no rule took) and <out-dir>/dropped.csv (rows a --drop / --drop-name removed, with the
pattern text that hit in a `reason` column), and prints the count per list, the most common unmatched categories and the
most common drop reasons, so it is visible what the rules left out and what they threw away. `unmatched` and `dropped`
can't be list names. Repeated sites are left to new-list.ts, which drops them.

Example (three lists out of one broad Overture pull; put the narrow rules first):
  python3 -I scripts/split-candidates.py /tmp/cand/split /tmp/cand/ov.nz.csv /tmp/cand/fsq.nz.csv \\
    --drop='\\bbar\\b|pub' --name-if-category=generic \\
    --list='repair:repair:phone repair|screen repair' --list='stores:phone_store|phone store' --list='carriers:telecom|internet_service'
"""
import collections, csv, os, random, re, sys

args = sys.argv[1:]
flags = [a for a in args if a.startswith('--')]
pos = [a for a in args if not a.startswith('--')]
opt = lambda name: [f[len(name) + 1:] for f in flags if f.startswith(name + '=')]
if len(pos) < 2 or not opt('--list') or '--help' in flags:
    sys.exit(__doc__)
out_dir, inputs = pos[0], pos[1:]
rx = lambda p: re.compile(p, re.I) if p else None


def parse_rule(spec):
    parts = spec.split(':', 2)
    if len(parts) < 2 or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', parts[0]) or not (parts[1] or (len(parts) > 2 and parts[2])):
        sys.exit(f'bad --list {spec!r}: expected <list>:<category regex>[:<name regex>]')
    if parts[0] in ('unmatched', 'dropped'):
        sys.exit(f'bad --list {spec!r}: {parts[0]!r} is the name of an output file of its own')
    return parts[0], rx(parts[1]), rx(parts[2] if len(parts) > 2 else '')


rules = [parse_rule(s) for s in opt('--list')]
drop_cat = [rx(p) for p in opt('--drop')]
drop_name = [rx(p) for p in opt('--drop-name')]
keep_name = [rx(p) for p in opt('--keep-name')]
# Catch-all labels of both taxonomies (after `_` -> space): Overture professional_service, b2b_service, corporate_or_business_office,
# travel_and_transportation, ...; Foursquare "Business and Professional Services" and its "> Office" / "> Business Service".
GENERIC = (r'^(professional services?|b2b services?|business services?|corporate or business office|office|travel and transportation'
           r'|travel services?|transportation services?|business and professional services'
           r'|business and professional services > (office|business service|management consultant)'
           r'|travel and transportation > transportation service)$')
gate_opt = opt('--name-if-category')
# Several values are OR-combined; the word `generic` stands for GENERIC (`--name-if-category=generic --name-if-category=b2b.cleaning`).
name_gate = rx('|'.join(f'(?:{GENERIC if g == "generic" else g})' for g in gate_opt)) if gate_opt else None
gated = bool(gate_opt)
sample_opt = opt('--sample')
sample_n = int(sample_opt[-1]) if sample_opt else 3
norm = lambda c: re.sub(r'\s+', ' ', c.replace('_', ' ')).strip()
# A category is a (raw, normalised) pair; a regex fits if it fits either form.
cat_fits = lambda r, cat: bool(r.search(cat[0]) or r.search(cat[1]))


def drop_reason(category, name):
    """The --drop / --drop-name pattern that removes this row, or None (also when a --keep-name rescues it)."""
    if any(k.search(name) for k in keep_name):
        return None
    for d in drop_cat:
        if (m := d.search(category[0]) or d.search(category[1])):
            return f'--drop {m.group(0).lower()}'
    for d in drop_name:
        if (m := d.search(name)):
            return f'--drop-name {m.group(0).lower()}'
    return None


def name_counts(category):
    """Whether a name-only match counts for a row with this category."""
    return not gated or not category[1] or bool(name_gate and cat_fits(name_gate, category))


def pick(category, name):
    """(list, 'category' | 'name') for the first rule that fits, else (None, None)."""
    for lst, cat, nm in rules:
        if cat and cat_fits(cat, category):
            return lst, 'category'
        if nm and nm.search(name) and name_counts(category):
            return lst, 'name'
    return None, None


SECOND_LEVEL = {'com', 'net', 'org', 'gov', 'govt', 'edu', 'co', 'ac', 'asn', 'id', 'or', 'ne', 'go', 'gob', 'gouv', 'nom', 'school', 'mil', 'ltd', 'plc'}


def site_keys(url):
    """(host + path, registrable domain) of a URL, lower case, without www. and trailing slash (a light registrable-domain
    guess: the last three labels for example.com.au / example.co.nz / example.co.uk, else the last two)."""
    u = re.sub(r'^[a-z][a-z0-9+.-]*://', '', url.strip().lower()).split('#')[0].split('?')[0]
    host, _, path = u.partition('/')
    host = re.sub(r'^www\.', '', host.split(':')[0])
    labels = host.split('.')
    domain = '.'.join(labels[-3:]) if len(labels) >= 3 and labels[-2] in SECOND_LEVEL and len(labels[-1]) == 2 else '.'.join(labels[-2:])
    return host + ('/' + path.rstrip('/') if path.rstrip('/') else ''), domain


def load_categories(files):
    """host+path -> category and domain -> category from candidate files (the first non-empty category of each wins)."""
    by_key, by_domain = {}, {}
    for f in files:
        with open(f, newline='') as fh:
            for r in csv.DictReader(fh):
                site, cat = (r.get('website') or '').strip(), (r.get('category') or '').strip()
                if not site or not cat:
                    continue
                key, domain = site_keys(site)
                by_key.setdefault(key, cat)
                by_domain.setdefault(domain, cat)
    return by_key, by_domain


lists = collections.defaultdict(list)
by_name = collections.defaultdict(list)
unmatched, dropped, no_site = [], [], 0
known_keys, known_domains = load_categories(opt('--categories-from'))
filled = collections.Counter()
for f in inputs:
    with open(f, newline='') as fh:
        for r in csv.DictReader(fh):
            site = (r.get('website') or '').strip()
            if not site:
                no_site += 1
                continue
            name, raw = (r.get('name') or '').strip(), (r.get('category') or '').strip()
            if not raw and (known_keys or known_domains):
                key, domain = site_keys(site)
                if key in known_keys:
                    raw = known_keys[key]; filled['site'] += 1
                elif domain in known_domains:
                    raw = known_domains[domain]; filled['domain'] += 1
            category = (raw, norm(raw))
            row = {'name': name, 'website': site, 'category': raw}
            if (reason := drop_reason(category, name)):
                dropped.append({**row, 'reason': reason})
            elif (picked := pick(category, name))[0]:
                lists[picked[0]].append(row)
                if picked[1] == 'name':
                    by_name[picked[0]].append(row)
            else:
                unmatched.append(row)

os.makedirs(out_dir, exist_ok=True)
for lst, rows in [*lists.items(), ('unmatched', unmatched)]:
    with open(os.path.join(out_dir, f'{lst}.csv'), 'w', newline='') as fh:
        w = csv.DictWriter(fh, ['name', 'website', 'category']); w.writeheader(); w.writerows(rows)
with open(os.path.join(out_dir, 'dropped.csv'), 'w', newline='') as fh:
    w = csv.DictWriter(fh, ['name', 'website', 'category', 'reason']); w.writeheader(); w.writerows(dropped)
rng = random.Random(0)
seen_lists = set()
for lst, _, _ in rules:
    if lst in seen_lists:
        continue
    seen_lists.add(lst)
    rows = lists.get(lst, [])
    named = by_name.get(lst, [])
    print(f'{lst}: {len(rows)}' + (f' ({len(named)} only by a name word)' if named else ''))
    for r in rng.sample(rows, min(sample_n, len(rows))):
        print(f"    {r['name'][:50]} | {r['website'][:60]} | {r['category'][:50]}")
    for r in rng.sample(named, min(sample_n, len(named))):
        print(f"    name only: {r['name'][:50]} | {r['website'][:60]} | {r['category'][:50] or '(no category)'}")
print(f'dropped {len(dropped)}, unmatched {len(unmatched)}, without website {no_site} -> {out_dir}/')
if known_keys or known_domains:
    print(f"--categories-from: filled {filled['site']} categories by site, {filled['domain']} by domain")
top = collections.Counter(r['category'] or '(none)' for r in unmatched).most_common(15)
if top:
    print('most common unmatched categories: ' + ', '.join(f'{c} {n}' for c, n in top))
reasons = collections.Counter(r['reason'] for r in dropped).most_common(15)
if reasons:
    print('dropped by (see dropped.csv): ' + ', '.join(f'{r} {n}' for r, n in reasons))
