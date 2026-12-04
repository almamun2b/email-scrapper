import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbFiles, OUT_DIR, type DbFiles } from '../paths.js';
import { closePrisma, createPrisma, type Prisma } from './client.js';
import { ListDirectory } from './lists.js';
import { ListLocks } from './locks.js';
import { PagesRepo, type PagesView, type Provenance } from './pages-repo.js';
import { RunsRepo } from './runs-repo.js';
import { SitesRepo, type ListRef } from './sites-repo.js';

export interface BeginList {
  cat: string;
  list: string;
  run: string;
  /** What the run is doing with the list: 'scrape', 'retry failed + capped', 'new-only', 'summary'... */
  mode: string;
  sites: number;
  /** The list already has an output CSV. */
  outputExists: boolean;
  /** A retry or --new-only run: builds on the list's current results instead of starting a new generation. */
  keep: boolean;
}

export interface OpenOptions {
  /** For --dry-run and reports: writes nothing (a missing database is not created: an empty one stands in). */
  readOnly?: boolean;
}

/**
 * The database in results/db/scraper.db (SQLite through Prisma): pages, site results and run history behind small
 * repositories. Several runs may use it at once; SQLite serialises their writes, and a list is processed by one run
 * at a time (`lockList`). Use `Db.open()`, and `close()` when done: it writes the pages still buffered.
 */
export class Db {
  readonly files: DbFiles;
  readonly sites: SitesRepo;
  readonly runs: RunsRepo;
  readonly pages: PagesRepo;
  readonly lists: ListDirectory;
  private readonly locks: ListLocks;
  private closed = false;

  private constructor(readonly outDir: string, readonly prisma: Prisma, private readonly opts: OpenOptions, private readonly scratch: string | undefined, runId: () => string) {
    this.files = dbFiles(outDir);
    this.lists = new ListDirectory(prisma);
    const ro = !!opts.readOnly;
    this.sites = new SitesRepo(prisma, this.lists, ro);
    this.runs = new RunsRepo(prisma, this.lists, ro);
    this.pages = new PagesRepo(prisma, this.lists, ro);
    this.locks = new ListLocks(prisma, this.lists, runId);
  }

  static async open(outDir = OUT_DIR, opts: OpenOptions = {}, runId: () => string = () => String(process.pid)): Promise<Db> {
    const files = dbFiles(outDir);
    let file = files.sqlite;
    let scratch: string | undefined;
    if (opts.readOnly && !fs.existsSync(file)) {
      scratch = path.join(os.tmpdir(), `scraper-empty-${process.pid}-${Date.now()}.db`); // nothing is created under results/
      file = scratch;
    } else if (!opts.readOnly) {
      fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    }
    const prisma = await createPrisma(file, { readOnly: opts.readOnly && !scratch });
    if (!opts.readOnly) { try { fs.chmodSync(file, 0o600); } catch { /* not ours to change */ } } // it holds personal data
    const db = new Db(outDir, prisma, opts, scratch, runId);
    await db.pages.init();
    return db;
  }

  /** The page store as one crawl sees it: what it stores is credited to `who`. */
  pagesFor(who: Provenance): PagesView {
    if (this.opts.readOnly) throw new Error('the database is open read-only');
    return this.pages.view(who);
  }

  /** The PID of another live run working on a list, if any. */
  lockHolder(cat: string, list: string): Promise<number | undefined> {
    return this.locks.holder(cat, list);
  }

  /** Lists another live run is working on right now. */
  liveLocks(): Promise<{ list: string; pid: number; run: string; at: number }[]> {
    return this.locks.live();
  }

  /** Locks left by runs that are gone. */
  staleLocks(): Promise<{ list: string; pid: number }[]> {
    return this.locks.stale();
  }

  /** The lock on one list, so two runs never process it at once. Throws LockedError if a live run holds it. Released by close(). */
  lockList(cat: string, list: string): Promise<() => Promise<void>> {
    if (this.opts.readOnly) throw new Error('the database is open read-only');
    return this.locks.acquire(cat, list);
  }

  /** The generation of a list's current results: the newest one that has rows or was started. 0 if the list was never scraped. */
  async generation(cat: string, list: string): Promise<number> {
    return Math.max(await this.runs.startedGeneration(cat, list), await this.sites.generation(cat, list));
  }

  /**
   * Starts (or resumes) processing a list, and records it in the history. An interrupted list resumes in its own
   * generation. Otherwise a list that already has an output opens the next generation for a plain re-scrape
   * (the old results stay in the database, ignored), and a retry or --new-only run keeps the current one.
   */
  async beginList(o: BeginList): Promise<ListRef & { resumed: boolean; fresh: boolean }> {
    const interrupted = await this.runs.interrupted(o.cat, o.list);
    const current = await this.generation(o.cat, o.list);
    const resumed = !!interrupted;
    const fresh = !resumed && o.outputExists && !o.keep && current > 0;
    const generation = resumed ? Math.max(interrupted!.generation, current) : fresh ? current + 1 : Math.max(current, 1);
    await this.runs.append({ type: 'list.start', run: o.run, cat: o.cat, list: o.list, generation, mode: o.mode, sites: o.sites, resumed, fresh });
    return { cat: o.cat, list: o.list, generation, run: o.run, resumed, fresh };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.pages.close();
      await this.locks.releaseAll();
    } finally {
      await closePrisma(this.prisma, { readOnly: !!this.opts.readOnly && !this.scratch });
      if (this.scratch) for (const ext of ['', '-wal', '-shm']) fs.rmSync(this.scratch + ext, { force: true });
    }
  }
}
