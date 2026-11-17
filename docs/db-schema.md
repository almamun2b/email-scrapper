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
- **Newest copy wins.** A page, and a site in a generation, is one row; writing it again replaces the row (a page is replaced only by a copy at least as new). Nothing piles up, so there is no compaction step.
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

- **`pages`**: `mode` is `http` (plain fetch) or `browser` (Chromium); the two never stand in for each other. `page_key` is `pageKey(url)` from `src/urls.ts` (no scheme, tracking params, `www.`, trailing slash). A page older than `--revalidate` days (default 30) is asked about again with `If-None-Match` / `If-Modified-Since`: a **200** replaces the row, a **304** only updates `fetched_at`. `links` is a zstd-compressed JSON array (it is most of a page's bytes and is only ever read whole); the emails stay readable JSON.
- **Writes are batched.** `PageWriter` collects a crawl's pages and writes them every 250 ms (or 500 pages) in one transaction of multi-row upserts; until then they are served from memory, so a crawl always sees its own writes. A crash loses at most that last quarter second of fetched pages (they are fetched again). Site results are written one transaction each and are durable when `append()` returns.
- **Generations.** A fresh re-scrape of a finished list writes `generation + 1`; the earlier generation stays and can still be read. Within a generation the newest row of a site wins, and a retry that re-crawls a failed site first *drops* its row so an interrupted retry still redoes it.
- **Interrupted lists.** A list is interrupted when its latest `list_runs` row has no `ended_at` (a run that died or hit an error never ended it); the next plain run resumes it in the same generation.
- **Locks.** A lock is one row, taken with a single atomic insert; a row whose pid is gone (same host) is taken over with a compare-and-swap. A lock from another machine can't be checked, so it expires after 6 hours.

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
