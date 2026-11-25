---
name: build-target-lists
description: Build categorized website lists (websites/<topic>-<cc>/<list>.<cc>.csv) for any client TARGETS in any countries (default AU and NZ) from this repo's offline place sources (Overture, Foursquare, OSM Geofabrik/Overpass, Wikidata, member maps) without web search, with minimal token use. Analyzes the targets into list categories and asks for confirmation before pulling anything. Use this whenever the owner asks to find, collect, generate or add target websites, businesses or places for a sector ("theme parks, zoos and duty free in AU and NZ", "all dentists in NZ", "client wants emails for X"), even if they don't say "list" or name a script. Not for scraping emails from a list that already exists (that is `npm run scrape`).
---

# Build target website lists

The owner hands over a client brief: **TARGETS** (one or more sectors, free text) and countries (default **AU, NZ**). There is
**no cap and no target number by default**: collect every matching site the sources have, and never stop at a round figure.
Only compare against a number when the owner gives one in the brief. The job
ends with new, deduplicated `name,website` CSVs in `websites/`, sorted into lists, plus a short report. Emails are **not**
scraped here; the owner asks for that separately.

The full method, every flag and the pitfalls are in `docs/finding-target-websites.md`, and the rules for list files are in
AGENTS.md "Building website lists". Everything below is a condensed version of both, so you normally don't need to open
them. When you get stuck, `grep -n -A8 '<word>' docs/finding-target-websites.md` for the relevant part instead of reading
the whole file.

## Ground rules

- **No web search.** Don't use WebSearch, web-search MCPs, Firecrawl/Tavily/Bright Data search, or
  `docs/finding-target-websites-by-web-search.md`. The sources are the local caches and public data APIs below.
  `curl` on a specific site (a liveness or `<title>` check, an association's member JSON) is fine.
- **Tokens matter more than speed.** The source scripts print summaries; read those, never the CSVs. Use `wc -l`,
  `cut -d, -f3 | sort | uniq -c | sort -rn | head`, `shuf -n 20`, and pipe long output through `tail -n 40` or `grep`.
  Combine steps into one Bash call (a `for cc in au nz` loop) instead of one call per file. Don't spawn subagents.
- **Ask before pulling.** Phase 1 is read-only. Nothing goes into `websites/` until the owner has confirmed the plan.
- **List file rules** (these exist because the scraper dedupes by host + path across a folder, and a scraped list is
  final): `new-list.ts` and `split-chains.py` choose the file. Never hand-edit a CSV in `websites/`. Add only sites
  that aren't in the category folder yet, never pad a list with off-topic businesses, and never make up a site.
- Don't commit, and don't scrape. At the end, offer to do either.

## Phase 1: Analyze and confirm (read-only)

1. **Parse the brief.** List each sector in TARGETS and split broad ones into sub-types the client would think of
   separately (for example "theme parks, zoos, animal/reptile parks" becomes theme parks, water parks, zoos and aquariums,
   wildlife/reptile parks and sanctuaries, and possibly family entertainment). Note the countries and any target counts.
2. **Check what exists.** Run `ls websites/` and, for any folder that matches a sector,
   `wc -l websites/<folder>/*.csv | tail -n 20` and `ls results/emails/<folder>/ 2>/dev/null`. An existing folder is
   reused, so new sites join its unscraped files, or the next `-N` file once a list has been scraped. Say this in the plan.
3. **Map each sub-type to source selectors**, then check them against the local caches in one call per source per country,
   with one combined regex (each call takes under a second):
   ```bash
   python3 scripts/overture-places.py NZ --list-categories='amusement|zoo|aquarium|wildlife|reptile|water_park|duty' | head -30
   python3 scripts/fsq-places.py list-categories NZ 'amusement|zoo|aquarium|wildlife|reptile|water park|duty' | head -30
   ```
   The values are case-insensitive regexes. Look at what they catch by accident: `tax` matches *Taxi*, `theme` matches
   `theme_restaurant`, `tire` matches `retirement`, `pet` matches `petting_zoo`. Tighten the regexes before you show the
   plan. Pick OSM `--match` selectors from known tags (`tourism=theme_park`, `tourism=zoo`, `zoo~.`, `leisure=water_park`,
   `shop=duty_free`), and Wikidata classes for notable places (`npx tsx scripts/wikidata-places.ts --find-class='<words>'`
   looks up QIDs. Read the descriptions, because "reptile park" also finds a video game. Known ones: zoo `Q43501`,
   theme park `Q194195`, amusement park `Q2416723`).
4. **Present the plan** as one compact table and ask with AskUserQuestion (options: go ahead / adjust). Stop until the
   answer comes.

   | Folder | List | Overture category | FSQ category | OSM match | Name regex / drops | Existing |
   |---|---|---|---|---|---|---|
   | theme-park-nz | zoos-aquariums | `^zoo$\|aquarium\|petting_zoo` | `> Zoo\|Aquarium` | `tourism=zoo` | drop `zoo advertising` | 7 lists, scraped |
   | duty-free-nz | duty-free | `duty_free` | `Duty-free` | `shop=duty_free` | name `duty.?free\|tax.?free` (gated) | new |

   After the table, list which sources will run (with cache dates from `ls data/overture data/fsq data/osm-pbf`), anything
   left out and why, and the chain list names (`<topic>-chains`).

## Phase 2: Pull candidates (after confirmation)

Work in a scratch folder, `$S` = the session scratchpad if there is one, else `/tmp/cand/<topic>`. One pull per source per
country takes all the categories of the batch, because the `category` column lets the splitter sort them afterwards.

```bash
S=/tmp/cand/<topic>; mkdir -p $S
for CC in AU NZ; do cc=${CC,,}
  python3 scripts/overture-places.py $CC $S/ov.$cc.csv --category='<regex>' --name='<regex>' | tail -n 3
  python3 scripts/fsq-places.py query $CC $S/fsq.$cc.csv --category='<regex>' --name='<regex>' | tail -n 3
  python3 scripts/pbf-places.py $CC $S/osm.$cc.csv --match='tourism=theme_park' --match='tourism=zoo' | tail -n 3
  npx tsx scripts/wikidata-places.ts $cc $S/wd.$cc.csv --class=Q43501 --class=Q194195 | tail -n 3
done
```

- **Caches:** Overture and Foursquare queries read `data/overture/` and `data/fsq/`. If a country is missing, `extract <CC,…>`
  fills it once per release (Overture takes about 10–15 min per country from S3; Foursquare needs `HF_TOKEN` in `.env` and
  20–40 min). Run either in the background with `nohup … > $S/x.log 2>&1 &` and wait on its PID. Geofabrik `.pbf` files
  in `data/osm-pbf/` are downloaded by the owner (the script prints the URL), so ask before fetching one.
- **Overpass** (`fetch-osm-places.ts`) is the online alternative to the `.pbf`, and has often been down. Use it only when
  there is no extract, and expect to re-run it (it resumes).
- **Name regexes** pick up places with a vague category. A broad word (`express`, `custom`, `sanctuary`, `free`) must be
  gated in the splitter with `--name-if-category=generic`, otherwise day spas called "Sanctuary" get in.
- **Member or association maps** (zoo association, industry body) are optional. Use one only when the owner names it, or
  when a well-known body exists for the sector and its member list is public JSON or HTML. Check its robots.txt and keep
  only member websites. Don't spend tokens hunting for one.
- **Named examples** the owner gives (for example "Dreamworld") that no pull found: check the site answers
  (`curl -sIL -o /dev/null -w '%{http_code}' <url>`), write a two-line `name,website` CSV and add it in Phase 3.

Plain `python3` for the source scripts (they need `--user` installs of duckdb/osmium); `python3 -I` for
`split-candidates.py` and `split-chains.py`.

## Phase 3: Split, add, check

1. **Split every source of a country at once** (no merge step needed):
   ```bash
   python3 -I scripts/split-candidates.py $S/split-$cc $S/ov.$cc.csv $S/fsq.$cc.csv $S/osm.$cc.csv $S/wd.$cc.csv \
     --name-if-category=generic --drop='<off-topic categories>' --drop-name='<off-topic names>' \
     --list='<narrow list>:<cat regex>:<name regex>' --list='<broad list>:<cat regex>' --sample=3 | tail -n 60
   ```
   Narrow rules first; the first rule that fits wins. Read the per-list counts, the "name only" samples, the top
   unmatched categories and the drop reasons, then fix the rules and re-run once or twice. Accept a small unmatched
   remainder instead of chasing it.
2. **Dry run, then write**, one loop per country, narrow lists first:
   ```bash
   for l in <list1> <list2>; do npx tsx scripts/new-list.ts <topic>-$cc $l $cc $S/split-$cc/$l.csv --only-country --dry-run \
     | tail -n 30; done
   ```
   In the shared-domains report, many names on one domain means a platform (booking, directory): `--block=` it, and add
   it to `src/data/blocked-domains.txt` (grouped by kind of platform) if it is generic. One name on many pages is a chain.
   Then run the same loop without `--dry-run`. Sites removed by hand go in `--exclude=a.com,b.com/page`, so no later
   batch brings them back. Government sites are dropped unless `--keep-gov` (the owner decides per sector).
3. **Chains:** all of a batch's new files in one call:
   `python3 -I scripts/split-chains.py websites/<topic>-$cc websites/<topic>-$cc/<first>.$cc.csv <topic>-chains $cc websites/<topic>-$cc/<other>.$cc.csv …`
   (the chains base and the country come after the first file).
4. **Validate and spot-check:**
   ```bash
   npx tsx scripts/validate-lists.ts websites/<topic>-au websites/<topic>-nz --only-country | tail -n 20
   git diff --stat websites/; git diff -U0 websites/ | grep '^+[^+]' | shuf -n 20
   ```
   Is each row the sector, and the business's own site? Use a `<title>` check (`curl -sL <url> | grep -o '<title>[^<]*'`)
   only on a few doubtful or high-value rows. Remove misfits with `--exclude` (unscraped files can be fixed with
   `validate-lists.ts --write`).

## Phase 4: Report

Per country, one small table: list file, new sites, duplicates dropped, total in the category folder. Add a comparison with
a target and the shortfall only if the owner gave a number; otherwise just report the real counts. Below it: sources used (with release dates), noise you blocked or excluded,
and what is left if coverage is short (the web-search route or a Google Places key, both only if the owner wants them).
Add one row to the "Batch log" table in `docs/finding-target-websites.md` (date, topic, country, files, sources), because
later batches use it to tell what has been covered. Then offer to commit the lists, or to scrape them
(`npm run scrape -- websites/<topic>-<cc>/…`).
