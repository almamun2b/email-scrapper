# The database (`results/db/scraper.db`)

Everything the scraper remembers is one SQLite file, `results/db/scraper.db`, used through Prisma 7 (`prisma/schema.prisma`, generated client in `src/generated/prisma/`, better-sqlite3 driver adapter). Code never touches it directly: `Db` (`src/db/open.ts`) hands out repositories (`PagesRepo`, `SitesRepo`, `RunsRepo`) and a list lock; everything else asks them.

```
results/
  db/
    scraper.db          the database (+ scraper.db-wal / -shm while a run has it open)
    pages.jsonl ...     the old JSON-lines files (pages, sites, run-history, indexes): kept, only read by `npm run db:import`
  emails/<category>/<list>.csv, filtered/…, unique/…      outputs, rebuilt from the database
prisma/
  schema.prisma         the tables below
  migrations/           SQL migrations; applied automatically when a run opens the database
```

## Rules

- **The file holds personal data**: created readable by its owner only. Never hand-edit, delete or truncate it; only the scraper's code changes it (and `prisma migrate` for schema changes, see below). Make a copy before trying anything risky: `sqlite3 results/db/scraper.db ".backup copy.db"` is safe while nothing is writing.
- **Newest copy wins.** A page, and a site in a generation, is one row; writing it again replaces the row (a page is replaced only by a copy at least as new). Nothing piles up from rewriting, so a scrape never needs a compaction step; only deleting pages on purpose leaves free space behind (see [Clearing the page cache](#clearing-the-page-cache)).
- **Many runs, one database.** SQLite serialises writers (WAL mode, a 15 s busy timeout), so several scraping runs can share it. What can't happen twice is one list being processed by two runs: `list_locks` stops that.
- **Timestamps are epoch milliseconds** (the adapter's `unixepoch-ms` format), so they compare and index as plain integers.
- **Connection settings** (`src/db/client.ts`): WAL, `synchronous=NORMAL`, `busy_timeout=15000`, `foreign_keys=ON`, 256 MB page cache, 1 GiB memory-mapped reads. A crash can lose the last moments of writes, never corrupt the file. `PRAGMA optimize` runs on close.

## Tables

| table | what | key / indexes |
|---|---|---|
| `categories`, `lists` | the category folders and the lists inside them (`websites/<category>/<list>.csv`) | `categories.name` unique; `lists (category_id, name)` unique |
| `runs` | one scraper process: pid, argv, options, node, start/end | `id` = the run id (8 hex; `legacy` for imported history) |
| `list_runs` | one processing of a list by a run: generation, mode, sites, resumed/fresh, start, **end (null = interrupted)**, status, counts, reasons, the human summary text | `(list_id, started_at)` |
| `output_runs` | a filtered CSV (`filter`) or a combined unique list (`unique`) that was written, with its summary | `run_id` |
| `pages` | every fetched page, once, whatever the category: url, title, emails (JSON), links (zstd JSON), etag / last-modified, `fetched_at`, `gone` (a known 404/410), who fetched it (`list_id`, `site`, `run_id`) | `(mode, page_key)` unique; `host`; `list_id` |
| `site_results` | the result of one site in one generation of one list (the `SiteResult` fields as columns; `resume` is the saved crawl state, zstd JSON; `extra` keeps any field this version has no column for) | `(list_id, generation, site)` unique; `(list_id, generation)`; `error` |
| `site_emails` | the emails of a site result, in their original order, with the page they were found on | `(site_result_id, position)`; `email` |
| `list_locks` | which run is working on a list (pid, host, since) | `list_id` |
| `import_sources` | progress of the import from the old JSON-lines files | `path` |

Semantics worth knowing:

- **`pages`**: `mode` is `http` (plain fetch) or `browser` (Chromium); the two never stand in for each other. `page_key` is `pageKey(url)` from `src/urls.ts` (no scheme, tracking params, `www.`, trailing slash). A page older than `--revalidate` days (default 30) is asked about again with `If-None-Match` / `If-Modified-Since`: a **200** replaces the row, a **304** only updates `fetched_at`. `links` is a zstd-compressed JSON array (it is most of a page's bytes and is only ever read whole); the emails stay readable JSON. The table is a cache: `npm run db:clear-pages` (`scripts/clear-pages.ts`, through `PagesRepo.count` / `deleteOlderThan` / `compact`) deletes every page or those older than N days, in batches, then VACUUMs; dry run without `--write`, refused while a list lock is live. Nothing else references a page row, so results and history are unaffected.
- **Writes are batched.** `PageWriter` collects a crawl's pages and writes them every 250 ms (or 500 pages) in one transaction of multi-row upserts; until then they are served from memory, so a crawl always sees its own writes. A crash loses at most that last quarter second of fetched pages (they are fetched again). Site results are written one transaction each and are durable when `append()` returns.
- **Generations.** A fresh re-scrape of a finished list writes `generation + 1`; the earlier generation stays and can still be read. Within a generation the newest row of a site wins, and a retry that re-crawls a failed site first *drops* its row so an interrupted retry still redoes it.
- **Interrupted lists.** A list is interrupted when its latest `list_runs` row has no `ended_at` (a run that died or hit an error never ended it); the next plain run resumes it in the same generation.
- **Locks.** A lock is one row, taken with a single atomic insert; a row whose pid is gone (same host) is taken over with a compare-and-swap. A lock from another machine can't be checked, so it expires after 6 hours.

## Clearing the page cache

`pages` is a cache: deleting a row only means the next scrape that reaches that page fetches it in full again
(no `If-None-Match` / 304 revalidation, since the stored validators are gone). Nothing else references a page row,
so lists, `site_results`, `site_emails` and the run history are unaffected, and `--summary-only`, resume and the
`--retry-*` flags keep working.

```bash
npm run db:clear-pages -- --older-than        # pages fetched more than 30 days ago (--revalidate's default); counts only
npm run db:clear-pages -- --older-than=90     # more than 90 days ago
npm run db:clear-pages -- --all               # every stored page
npm run db:clear-pages -- --all --write       # actually delete, then VACUUM
npm run db:clear-pages -- --all --write --no-vacuum
```

- **Dry run by default.** Without `--write` the script opens the database read-only and prints the stored pages and
  the matching ones (per mode, and how many are known 404s). `fetched_at` has no index, so counting reads the whole
  table once: a few minutes for a 5 GB file, and it competes for the disk with a running scrape.
- **Refused while a scrape runs.** With `--write` it stops if any `list_locks` row belongs to a live process: that
  run's buffered `PageWriter` would write pages straight back, and VACUUM needs the database to itself.
- **Deleting is batched** (20,000 rows per `DELETE`, `PagesRepo.deleteOlderThan`) so the WAL stays small and
  progress shows.

**Why VACUUM.** SQLite never shrinks the file when rows are deleted: their pages go on a free list inside
`scraper.db`, and later writes reuse them. Deleting a third of the pages leaves the file the same size, a third
empty. `VACUUM` rewrites the whole database into a new file holding only live data and swaps it in, so the file
shrinks and the space goes back to the disk. It changes no row and loses nothing; it only repacks.

What it costs:

- **Disk space:** while it runs the old and new copies exist side by side, so it needs free space about the size
  of the database (around 5 GB now).
- **Time:** it reads and writes the whole file, several minutes for a 5 GB database.
- **Exclusive access:** nothing else can write to the database while it runs (another reason a running scrape blocks it).

The script runs `PRAGMA wal_checkpoint(TRUNCATE)` before and after VACUUM (`PagesRepo.compact`): it moves what is
still in `scraper.db-wal` into the main file and empties the WAL, so the size shown afterwards is the real one.

**`--no-vacuum`** skips it: use it when the disk has less free space than the database, or when you only want the
old pages gone and don't care about the file size. The freed space stays inside the file and new pages fill it
first, so the file stops growing until that space is used up.

## Moving results after a category is re-sorted

When the lists of a category are renamed or re-sorted into another folder (`websites/<old>/` → `websites/<new>/`), the
stored results stay under the old list names and a scrape of the new lists would crawl those sites again.
`npm run db:move-results` (`scripts/move-results.ts`) copies them over:

```bash
npm run db:move-results -- --from=entertainments-au --to=theme-park-au          # dry run: per target list, what would move
npm run db:move-results -- --from=entertainments-au --to=theme-park-au --write  # back up, then move
```

- Every stored site of the `--from` lists (newest generation; copies in several lists merged with `mergeResults`) is
  matched to the target lists' input by `siteKey()` (host without `www.` + path) and stored with `SitesRepo.append`
  under the target's own URL, in the target's current generation (1 for a new list). The next plain scrape of that
  list counts those sites as done.
- Target lists that already have an output CSV are skipped (their next scrape opens a new generation), and so are
  sites the target already holds, so running it twice changes nothing.
- A source list whose input file is gone and whose last scrape is unfinished gets a `list.end` (status `moved`, a
  summary naming the target lists), so runs stop reporting it as interrupted. The source rows stay.
- `--write` is refused while a scrape runs, makes `results/db/scraper.backup-<time>.db` first (`VACUUM INTO`, about
  the size of the database; `--no-backup` skips it) and records the move as its own run.

## Changing the schema

1. Edit `prisma/schema.prisma`.
2. `npm run db:migrate:dev -- --name <what>` creates `prisma/migrations/<timestamp>_<what>/migration.sql` and applies it to the database named by `DATABASE_URL` (default `file:./results/db/scraper.db`; use a scratch file while developing: `DATABASE_URL=file:/tmp/dev.db npm run db:migrate:dev -- --name x`). Commit the migration.
3. `npm run db:generate` rebuilds the client (`npm install` does it too).
4. Runs apply pending migrations themselves when they open the database (same ledger and checksums as `prisma migrate deploy`, no CLI needed at run time). A change that rebuilds a table (SQLite can't alter a column) needs the owner's go-ahead and a backup first.

`npm run db:studio` opens Prisma Studio on the database.

## Importing the old JSON-lines files

Before 2026-11 the same data lived in `pages.jsonl` (+ `pages.idx`), `sites.jsonl` and `run-history.jsonl`. `npm run db:import` reads them (it never changes them) and fills the SQLite database:

- history first (one transaction), then site results (each row upserted in file order, drops applied), then the live page records (only the newest copy of each page, found through `pages.idx`);
- progress is kept in `import_sources`, so an interrupted import carries on where it stopped, a second run is a no-op, and a run after more lines were appended imports only those;
- run it with no scrape running. `npm run db:verify` then compares everything against the old files (`-- --every=50` samples the pages, `-- --skip=pages`).

The old files can be removed by the owner once the verification has passed; nothing reads them afterwards.

## Progress report

`npm run status` (`scripts/status.ts`) opens the database read-only and combines `SitesRepo.currentStats()` (per list: sites stored in the newest generation, with emails, failed, retry flags), `RunsRepo.latestEnds()` / `interruptedLists()` / `runInfo()`, the live locks (`Db.liveLocks()`, with run id and time) and the input lists under `websites/`. A run counts as running only while it holds a live `list_locks` row; a `runs` row without `ended_at` whose process is gone (a crash or kill) is ignored.
