# Finding target websites for any sector and country

The scraper needs a CSV of business websites (`name,website`). This is the playbook for building that CSV for **any
sector** (cafes, dentists, tyre shops, gyms, ...) in **any country**, with the fewest steps and tokens. Rules for the
files themselves (names, numbering, what counts as a site) are in [AGENTS.md](../AGENTS.md) "Building website lists".

## Pick the source (in this order)

| # | Source | Script | Yield | Cost / limits |
|---|---|---|---|---|
| 1 | **Overture Maps** (public parquet on S3) | `scripts/overture-places.py` | Bulk: thousands per country, most with a website | Free, needs `pip3 install --user duckdb`. Remote: ~8-15 min per country per query; after `extract AU,NZ` (once per release, one remote scan into the git-ignored `data/overture/`) every query is local and takes seconds |
| 2 | **OpenStreetMap**: Overpass API | `scripts/fetch-osm-places.ts` | Fewer sites, good local coverage | Free; public servers time out or refuse (retry later, it resumes) |
| 2b | OpenStreetMap: Geofabrik extract | `scripts/pbf-places.py` | Same data as 2, no Overpass needed; give a country code (`NZ`) instead of a file to use the newest extract in `data/osm-pbf/` | Download the country `.pbf` once (the script prints the Geofabrik URL from `src/data/countries.json`; NZ ~0.4 GB, AU ~1 GB), needs `pip install --user osmium` |
| 2c | **Foursquare OS Places** (free, gated parquet on Hugging Face) | `scripts/fsq-places.py` | Similar bulk to Overture, its own place database; consumer venues (food, shops) strong, trades weaker; also has an `email` field (not used yet, see below) | Free (HF account + accept the dataset once, `HF_TOKEN`). `extract` reads the whole table remotely once (~20–40 min, several countries in one scan) into `data/fsq/`; every later `query` is local and takes seconds |
| 2d | **Wikidata** (SPARQL, public) | `scripts/wikidata-places.ts` | Notable places only (zoos, theme parks, aquariums, museums, universities): tens per country, all with an official website | Free, no key; one request per class (`--class=Q…`, subclasses included; `--find-class='<words>'` looks up ids). Fills gaps of 1–2c |
| 2e | **Member and association maps** (zoo, industry or club associations) | none (a short `curl` + parse) | Tens of verified sites per country | Many "find a member" pages are map apps that load from a public JSON API (the ZAA map reads a WordPress REST route); find it in the app's JS bundle, check robots.txt, keep only the member websites |
| 3 | **Web search** by name + suburb for places with no website | [finding-target-websites-by-web-search.md](finding-target-websites-by-web-search.md) | ~15 % of searches give a site | Token-expensive, 200 searches per turn. Last resort for gaps |
| 4 | Google Places API | none yet | Best coverage | Needs an API key from the owner |

Not used: paid data sets, and scraping Yellow Pages, Yelp or TripAdvisor (terms).

## The procedure

Work in a scratch folder (`/tmp/cand`), never in `websites/` until the last step.

1. **Describe the sector** with a few words and regexes: a category regex for Overture (`tire`, `dentist`,
   `cafe|coffee`), and OSM tags for Overpass (find them on https://taginfo.openstreetmap.org: `shop=tyres`, `amenity=dentist`).
2. **Find the right Overture categories** (one query, prints category names with counts and how many have a website).
   Copy the countries into the local cache first, once per release; after that every `--list-categories` and pull reads the
   cache (seconds, no network; `--remote` forces the S3 scan):
   ```bash
   python3 scripts/overture-places.py extract AU,NZ
   python3 scripts/overture-places.py NZ --list-categories=tire
   ```
   The value is a case-insensitive regex, so one call can cover several words (`--list-categories='motel|hostel|resort'`);
   `fsq-places.py list-categories <CC> <regex>` works the same way. Use the names it prints in `--category`. Related
   categories are matched by regex, so `tire` covers `tire_shop` and `tire_dealer_and_repair`. Skip categories that are
   only near the sector (`retirement_home` also contains "tire").
3. **Pull candidates**. One pull per country can take several categories at once; the output has a `category`
   column, so one broad pull can be split into several lists afterwards:
   ```bash
   python3 scripts/overture-places.py AU /tmp/cand/tyres.au.csv --category='tire'
   python3 scripts/overture-places.py CA /tmp/cand/dentists.ca.csv --category='dentist' --bbox=-141,41.6,-52,83.2
   python3 scripts/overture-places.py AU /tmp/cand/pizza.au.csv --name='pizz' --category='pizza'   # label or name fits
   ```
   Add OpenStreetMap candidates for the gaps (optional; `--match` selectors are described at the top of the script):
   ```bash
   npx tsx scripts/fetch-osm-places.ts au /tmp/cand/tyres-osm.au.csv --match='shop=tyres'
   npx tsx scripts/fetch-osm-places.ts ca /tmp/cand/dentists-osm.ca.csv --match='amenity=dentist' --bbox=41.6,-141,83.2,-52
   ```
   Foursquare OS Places is another bulk pull, in two steps. `extract` copies the countries you name into the local,
   git-ignored `data/fsq/` cache (once per release, needs `HF_TOKEN`: accept the dataset once on Hugging Face, then put a
   read token in `.env`); `list-categories` and `query` then read only that cache (seconds, no token, no network) with the
   same flags as the Overture script (`--category`, `--name`, `--bbox`, `--include-no-website`):
   ```bash
   python3 scripts/fsq-places.py extract AU,NZ
   python3 scripts/fsq-places.py list-categories AU tyre
   python3 scripts/fsq-places.py query au /tmp/cand/fsq-tyres.au.csv --category='tire|tyre'
   ```
   `au` and `nz` have built-in areas; for another country pass any label plus `--bbox` (OSM wants south,west,north,east;
   Overture wants west,south,east,north).
   **Several lists from one pull** (a sector with sub-types, or several sectors pulled together): split the candidate
   files by rules with `scripts/split-candidates.py` instead of a one-off script. Rules are tried in order, first fit
   wins; a rule fits on its category regex or its name regex; `--drop` / `--drop-name` go first, `--keep-name` rescues.
   A category regex fits the category as written and with `_` read as a space, so `post office` covers Overture's
   `post_office` and Foursquare's `Post Office`. **Always pass `--name-if-category=generic`** when a name regex has a broad
   word (`express`, `custom`, `removal`, `forward`, `global`): a name-only fit then counts only for places whose category
   is empty or a catch-all (professional service, b2b service, office, …), not for a dance studio called "Express":
   ```bash
   python3 -I scripts/split-candidates.py /tmp/cand/split /tmp/cand/ov.au.csv /tmp/cand/fsq.au.csv \
     --drop='\bbar\b|pub' --name-if-category=generic --list='repair:repair:phone repair|screen repair' --list='stores:phone_store|phone store' \
     --list='carriers:telecom|internet_service'
   ```
   It writes `<list>.csv` per list, `unmatched.csv` and `dropped.csv` (what `--drop` / `--drop-name` removed, with the
   pattern text that hit in a `reason` column), and prints three random rows per list (`--sample=N`), the most common
   unmatched categories and the most common drop reasons: read them, they show what a rule caught wrongly, which
   categories your rules missed (add a rule or accept the loss) and whether a drop word threw away real businesses.
   Narrow rules go before broad ones. When one source category mixes the sector with another trade (Overture
   `b2b_cleaning_and_waste_management` holds cleaners and waste firms), give `--name-if-category` again to widen the gate:
   `--name-if-category=generic --name-if-category='b2b.cleaning'` (the values are OR-combined). Then
   run step 5 once per list file, narrow lists first, in one loop:
   ```bash
   for l in skip-bins liquid-waste recycling rubbish-collection; do
     npx tsx scripts/new-list.ts waste-au $l au /tmp/cand/split/$l.csv --only-country; done
   ``` Step 4 (merge) is not needed when the splitter reads all the sources at once.
4. **Merge** several candidate files into one (header once); duplicates are removed by the next step:
   ```bash
   head -n 1 /tmp/cand/a.csv > /tmp/cand/all.csv; tail -n +2 -q /tmp/cand/a.csv /tmp/cand/b.csv >> /tmp/cand/all.csv
   ```
5. **Make the list**. Dry run first; it drops invalid URLs, ordering/social/directory/`.edu` sites, duplicates and
   everything already in the category folder, and picks the file: the list's newest file while it is not scraped yet,
   else the next number (`tyre-shops-2.au.csv`, ...):
   ```bash
   npx tsx scripts/new-list.ts tyre-shops-au tyre-shops au /tmp/cand/all.csv --dry-run --only-country
   npx tsx scripts/new-list.ts tyre-shops-au tyre-shops au /tmp/cand/all.csv --only-country   # later batches join the same unscraped file
   ```
   The report lists **shared domains**: every registrable domain with 5+ candidate rows, with how many distinct names it
   carries. Many names on one domain is a platform (booking, rental, directory, link shortener) nobody listed yet: drop it
   with `--block=that.com` for this run, and add it to `src/data/blocked-domains.txt` (grouped by kind of platform, never
   by sector) if it will come back. One name on many pages is a chain (next paragraph). The report also prints
   **platform-looking hosts** at any row count (`app.`, `book.`, `bookings.`, `order.`, `portal.`, `my.` …, such as
   `app.meandu.com/order/<cafe>`), which the 5-row threshold misses: check them the same way.
   `--only-country` also drops sites whose domain belongs to another country (`.co.uk`, `.jp`, `.com.au` in an NZ list);
   generic domains (`.com`, `.net`, `.shop`, `.coffee`, ...) and the target country's own (`.com.au`) are kept.
   Chain rows (one domain, many store pages) are better in their own list. Give every list file of the batch in one call,
   so all chain rows land in one file. The argument order is `<folder> <first file> <chains base> <cc> [more files]`:
   the chains base and the country come **after the first file**, and the other files go last:
   `python3 -I scripts/split-chains.py websites/tyre-shops-au websites/tyre-shops-au/tyre-shops-2.au.csv tyre-chains au websites/tyre-shops-au/tyre-chains-x.au.csv …`.
   It checks the arguments before it touches any file, and writes the chains file before rewriting the shops files.
   It follows the numbering rule: `tyre-chains.au.csv` if there is none, else appended to the unscraped `-N`, else the next number.
6. **Validate** any list or whole category (duplicates inside a file and across files, platforms, invalid URLs). Dry run by default;
   `--write` only rewrites files that are not committed yet:
   ```bash
   npx tsx scripts/validate-lists.ts websites/tyre-shops-au websites/tyre-shops-nz --only-country
   ```
   With `--only-country` the country of each file is the `<cc>` in its name (`.au.csv`); `--only-country=ca` forces one for all files.
7. **Spot-check** about 20 random rows (is it the sector? is it the business's own site?), drop what does not fit, and look
   at the category column for off-topic types before `new-list.ts` (`cut -d, -f3 file | sort | uniq -c | sort -rn`).
   **Named targets the sources miss** (the owner names a company as an example, and it is not in any pull): check that the
   site answers (`curl -sIL -o /dev/null -w '%{http_code}' <url>`), write a two-line `name,website` CSV and add it with
   `new-list.ts …` (usually to the chains list). Only sites the owner named or that are found this way, never guesses.
   **Rows that came in by a name word** are where noise is: `split-candidates.py --sample=N` prints them per list
   ("name only: …"). A site removed by hand goes into the category's `.exclude` file (`new-list.ts --exclude=a.com,b.com/page`),
   so no later batch brings it back. **A mixed existing list** (plain `name,website`) is re-sorted into typed lists with
   `split-candidates.py <out> <list.csv> --categories-from=<pulls>... --list=…`: it takes each site's category from the
   Overture/Foursquare/OSM pulls by host + path, else by domain.
8. **Report** per country: new sites, duplicates dropped, total in the category against the owner's target, sources
   used, shortfall. Never pad with unrelated businesses or invent sites. If short, say which source is left
   (web search, Google Places key). Don't scrape emails until the owner asks.

## Conventions (short)

- Folder `websites/<topic>-<cc>/` (`tyre-shops-au`), file `<list>.<cc>.csv` (`<cc>` is any country code), header `name,website`.
- A scraped file is never edited. New sites join the list's newest file while it is unscraped (the base list too); `-2` starts only after the base is scraped, `-3` after `-2`.
- Duplicates are judged by host + path across the whole category folder, so the same business is never scraped twice.

## Pitfalls

- Overture returns each store of a chain separately: expect many rows on one domain (split them out, step 5). Their emails are the head office's.
- Overture has places with no website; they cannot be scraped. Counting only places with a website is the real yield.
- Overpass often answers `406`/`429`/timeouts, and in the 2026-11-24 batches it stayed at capacity for the whole run; the
  fetcher resumes from `<out>.tiles.jsonl`, so re-run it once later. If it is still refused, use the same `--match`
  selectors on a Geofabrik extract with `scripts/pbf-places.py` (source 2b; it also writes a `category` column from the main type tag): download the country `.pbf` once
  (`australia-latest.osm.pbf`, `new-zealand-latest.osm.pbf`) and every query is local: `pbf-places.py NZ <out.csv> --match=…`.
  OSM bus stops and wharves carry attraction names ("Stop 27 Cleland Wildlife Park", `translink.com.au/stop/…`): drop transport hosts.
- `python3 -I` hides a `pip --user` install: run the Python scripts with plain `python3`.
- A category word can match the wrong sector (`tire` in `retirement`, `cabin` in `cabinet_sales_service`), so look at
  `--list-categories` before pulling and at the splitter's unmatched categories after. Taxonomies also name one thing
  several ways (Overture `service_apartment`, `cottage`, `self_catering_accommodation`; Foursquare `Hotel Bar` is a bar),
  so check both sources' category lists, not only one.
- Broad name words catch other trades: `express` (car washes, dance studios), `custom` (car customisers),
  `removal` (stump, asbestos, rubbish removal), `forward` (design studios). Use `--name-if-category=generic` (step 3) and
  put such trades in `--drop-name`. Foursquare `Retail > Warehouse or Wholesale Store` is a shop and
  `Business and Professional Services > Warehouse` a warehouse: anchor such regexes (`> warehouse$`).
- A national network's store-locator pages (Australia Post `auspost.com.au/locate/...`, 2,600 rows) come in as one chain;
  drop them with `new-list.ts --block=` when the owner doesn't want them.
- Platforms (`src/data/blocked-domains.txt`) are dropped by `new-list.ts` and `validate-lists.ts`; a new one shows up in
  the shared-domains report long before anyone lists it. Government and education sites of any country (`.gov.au`,
  `.govt.nz`, `gov.uk`, `gc.ca`, `.gov`, `gouv.fr`, `ac.uk`, `edu.*` …, by public suffix) are dropped in code; pass
  `--keep-gov` (new-list.ts, validate-lists.ts) for a sector that needs them (political lists, schools). `split-chains.py` never moves a blocked or hosting (`src/data/hosting-domains.txt`) domain into a
  chains list, and prints rows/names per chain domain: many names on few rows is a directory to block.
- Domain country: `--only-country` keeps every generic ending and the target country's, and drops other 2-letter country endings. A few 2-letter endings are used as plain generic domains by local businesses (`.co .io .me .tv .ai .cc .ly .gd .to .fm .app`) and are kept; change `GENERIC_CC_TLDS` in `scripts/new-list.ts` to alter that. Australian chains' `.com.au` pages for NZ stores are dropped from NZ lists.
- Free-hosting pages (`wixsite.com`, `business.site`, `.my.canva.site`) are weak sites; keep them only if the owner wants everything.
- A `--drop` word can hide inside a wanted category: `pet` (for pet shops) also drops `petting_zoo`; use `pet(?!ting)`.
  Likewise a bare name word (`sanctuary`, `zoo`, `aquarium`) catches day spas, childcare, advertising agencies and fish
  shops: tie it to the sector (`wildlife|nature|eco … sanctuary`) and read the name-only sample.
- Data sources keep dead or repurposed domains (a duty-free shop's domain now hosting a quiz site): a `<title>` check
  (`curl -sL <url> | grep -o '<title>[^<]*'`) on the few named or high-value rows catches them.
- Any country: `src/data/countries.json` (built by `scripts/build-countries.ts`) gives every ISO code its box, Wikidata
  item and Geofabrik extract, so `overture-places.py`, `fetch-osm-places.ts`, `pbf-places.py` and `wikidata-places.ts`
  need no `--bbox` / `--country`. Boxes of countries crossing the 180° line (Fiji, Kiribati, Tuvalu) span all longitudes;
  pass `--bbox` for them.

## Batch log

| Date | Topic | Country | Files | Sources |
|---|---|---|---|---|
| 2026-11-03 | cafes, mechanics, tyre shops | AU, NZ | `cafes.<cc>`, `mechanics-2.<cc>`, `tyre-shops.<cc>` | OpenStreetMap |
| 2026-11-05 | same | AU, NZ | numbered `-2` files and `*-chains` lists | Overture Maps (release 2026-10-21.0): one broad pull per country with `--category='cafe|coffee|tire|automotive|...'`, then split by the `category` column |
| 2026-11-24 | telecom, insurance, hotels & accommodation | AU, NZ | new folders `telecom-<cc>`, `insurance-<cc>`, `hotels-<cc>` (about 41,300 sites, sub-type lists + `*-chains`) | Foursquare (release 2026-10-15, local cache) + Overture (release 2026-11-18.0), one broad pull per country for all three sectors, split by category + name; booking platforms were the main noise (now in `blocked-domains.txt`) |
| 2026-11-24 | freight & logistics (forwarders, couriers, customs brokers, 3PL/road freight, removalists) | AU, NZ | new folders `freight-<cc>` (about 5,260 sites, five lists + `freight-chains`) | Foursquare (release 2026-10-15, local cache) + Overture (release 2026-11-18.0); Overpass was at capacity and gave nothing. Broad name words (`express`, `customs`, `removal`) were the main noise, now handled by `split-candidates.py --name-if-category=generic` |
| 2026-11-24 | waste & rubbish collection (bin collection, skip bins, rubbish removal, recycling, liquid/hazardous, scrap metal) | AU, NZ | new folders `waste-<cc>` (about 3,000 sites, six lists + `waste-chains`; Cleanaway store pages are the main chain) | Foursquare (release 2026-10-15) + Overture (release 2026-11-18.0), one pull per country split by `split-candidates.py` with a custom `--name-if-category` regex (the Overture `b2b_cleaning_and_waste_management` category mixes cleaners and waste firms); Overpass was at capacity (no result); Bingo Industries was missing from both sources and added by hand |
| 2026-11-25 | theme parks, zoos, wildlife/reptile parks, family entertainment, duty free (+ the Dreamworld/Movie World/Wet'n'Wild related sites re-sorted from `entertainments-au`) | AU, NZ | new folders `theme-park-<cc>` (AU 1,659, NZ 257; 12 / 7 lists) and `duty-free-<cc>` (19 / 3) | Overture (2026-11-18.0), Foursquare, OSM via Geofabrik extracts (Overpass down), Wikidata (new script), ZAA member map, Aelia airport sitemaps |
| 2026-12-11 | client TARGETS: traffic control, transport, security, builders, plumbing, mining, councils/government, retail, hospitality, food manufacturing, facilities, aviation, automotive, healthcare/aged care + named companies | AU, NZ | new folders `traffic-control-`, `security-`, `construction-`, `plumbing-`, `mining-`, `government-` (kept with `--keep-gov`), `transport-`, `retail-`, `hospitality-`, `food-manufacturing-`, `facilities-`, `aviation-<cc>`, `healthcare-au`; additions in `auto-repair-`, `car-dealers-`, `healthcare-nz`; `major-companies` files (about 143,800 AU and 19,900 NZ sites). Freight, waste and hotels not re-pulled | Overture (2026-11-18.0), Foursquare (2026-10-15), OSM Geofabrik (2026-11-24), Wikidata; one broad pull per country. Overture `warehouse_club_store` is junk in AU; anchor `bus`, `pub`, `construction` regexes (they hit Business, Public Service, Construction Supplies Store) |

## Later: Foursquare emails (not implemented)

Owner decision: for now Foursquare is only a source of website lists. Its `email` field ("primary contact email address, if
available") is sparse, and the `extract` cache already keeps `email`, `tel` and `fsq_place_id`, so a later change needs no
new remote scan. `python3 scripts/fsq-places.py extract` prints how many places per country have a website and an email.

What a later implementation would hit (checked 2026-11-08):
- Nothing in the scraper imports emails that were not found by crawling. `readSites()` (`src/input.ts`) ignores every column
  except the website and the name, and `Found.source` (`src/extract.ts`) has no value for an external source.
- Least invasive route: carry an optional `email` column through the list, read it in `readSites()`, and inject it between
  `checkedResults` and `assignRows` in `src/run.ts` with `source: 'fsq'`. It then goes through `cleanEmail`, `--check-mx`
  and the dedupe like a crawled email, with no database schema change. A seed inside `scrapeSite` would also survive
  `--retry-*` runs and is stored in `sites.jsonl`, but needs plumbing through `runSite`, `scrapeSite` and `resumeSite`.
  Places with an email but no website would need their own `name,email,website,link` output.
- Access: Foursquare now delivers OS Places through its Places Portal (Iceberg catalog + access token) and the old public S3
  bucket is gone; Hugging Face is the second route (the one used here). The Iceberg route may scan faster.
