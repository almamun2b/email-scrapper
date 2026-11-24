import type { Found } from '../extract.js';
import { Prisma as P } from '../generated/prisma/client.js';
import { json, num, unpackLinks } from './codec.js';
import type { Prisma } from './client.js';
import type { ListDirectory } from './lists.js';
import { hostOfKey, idOf, PageWriter, type PageRow } from './page-writer.js';

export { hostOfKey };

/**
 * What one fetched page yielded, independent of the site that fetched it: any site of any category that reaches
 * the page again takes this instead of requesting it (a page is scraped once, ever).
 */
export interface PageRecord {
  url: string; // the page's final URL after redirects
  emails: Found[];
  title?: string; // the page's <h1> or <title> as a department name, when it has a usable one
  links: string[]; // crawlable same-site links, each page once; same-origin ones as path + query, resolved against `url`
  at: number; // when the page was fetched or last revalidated (epoch ms)
  etag?: string; // validators the server gave, to revalidate the page with a conditional request
  lastModified?: string;
}

/** `http`: fetched with plain HTTP; `browser`: rendered by Chromium (it sees what HTTP can't, so the two never stand in for each other). */
export type Mode = 'http' | 'browser';
/** Gets a page from the network. `stale` is the stored older copy to revalidate; `NOT_MODIFIED` says the server confirmed it is current. */
export type Fetch = (stale?: PageRecord) => Promise<PageRecord | typeof NOT_MODIFIED | null>;
export type Loaded = { rec: PageRecord; reused: boolean } | 'gone' | null;
/** What the cached copy answered a conditional request with: "unchanged" (a 304). `load()`'s fetch returns it instead of a record. */
export const NOT_MODIFIED = Symbol('not modified');

/** Who fetched a page, stored with it. `cat` and `list` are null for pages imported from before the database existed. */
export interface Provenance {
  cat: string | null;
  list: string | null;
  run: string;
  site?: string | null; // the input website whose crawl fetched the page
}

/** What the crawler uses: the store as seen by one crawl (it knows who is asking). */
export interface PagesView {
  readonly pages: number;
  /** The same store with the pages it stores credited to this input website. */
  withSite(site: string): PagesView;
  get(mode: Mode, key: string): Promise<PageRecord | undefined>;
  put(mode: Mode, key: string, rec: PageRecord, cutoff?: number): Promise<void>;
  markGone(mode: Mode, key: string, at?: number): void;
  load(mode: Mode, key: string, cutoff: number, fetch: Fetch): Promise<Loaded>;
  sitemap(origin: string, load: () => Promise<string[]>, complete: () => boolean): Promise<string[]>;
}

interface Entry { at: number; gone: boolean; rec?: PageRecord }

/** How many stored pages match, per mode; `gone` are known 404/410s (included in the mode counts). */
export interface PageCount { http: number; browser: number; gone: number; total: number }
interface CountRow { mode: Mode; n: bigint | number; gone: bigint | number | null; m: bigint | number | null; mgone: bigint | number | null }

const LOAD_BATCH = 300;

/** Reads page rows, collecting every key asked for in the same tick into one `WHERE (mode, page_key) IN (...)` query. */
class PageLoader {
  private queue = new Map<string, { mode: Mode; key: string; waiters: ((e: Entry | undefined) => void)[]; fail: ((err: unknown) => void)[] }>();
  private scheduled = false;

  constructor(private readonly prisma: Prisma) {}

  get(mode: Mode, key: string): Promise<Entry | undefined> {
    return new Promise((resolve, reject) => {
      const id = idOf(mode, key);
      const q = this.queue.get(id);
      if (q) { q.waiters.push(resolve); q.fail.push(reject); } else this.queue.set(id, { mode, key, waiters: [resolve], fail: [reject] });
      if (!this.scheduled) { this.scheduled = true; setImmediate(() => void this.run()); }
    });
  }

  private async run(): Promise<void> {
    this.scheduled = false;
    const batch = [...this.queue.values()];
    this.queue = new Map();
    for (let i = 0; i < batch.length; i += LOAD_BATCH) {
      const part = batch.slice(i, i + LOAD_BATCH);
      try {
        const rows = await this.prisma.$queryRaw<RawPage[]>`SELECT mode, page_key, fetched_at, gone, url, title, etag, last_modified, emails, links FROM pages
          WHERE (mode, page_key) IN (VALUES ${P.join(part.map((q) => P.sql`(${q.mode}, ${q.key})`))})`;
        const byId = new Map(rows.map((r) => [idOf(r.mode, r.page_key), entryOf(r)]));
        for (const q of part) for (const w of q.waiters) w(byId.get(idOf(q.mode, q.key)));
      } catch (err) {
        for (const q of part) for (const f of q.fail) f(err);
      }
    }
  }
}

interface RawPage {
  mode: Mode;
  page_key: string;
  fetched_at: bigint | number;
  gone: bigint | number;
  url: string | null;
  title: string | null;
  etag: string | null;
  last_modified: string | null;
  emails: unknown;
  links: Uint8Array | null;
}

export function entryOf(r: RawPage): Entry {
  const at = num(r.fetched_at);
  if (num(r.gone)) return { at, gone: true };
  const rec: PageRecord = { url: r.url ?? '', emails: json<Found[]>(r.emails) ?? [], links: unpackLinks(r.links), at };
  if (r.title !== null) rec.title = r.title;
  if (r.etag !== null) rec.etag = r.etag;
  if (r.last_modified !== null) rec.lastModified = r.last_modified;
  return { at, gone: false, rec };
}

/**
 * Every page ever visited (table `pages`; the newest copy of a (mode, pageKey) wins). Reads are batched, writes are
 * buffered (`PageWriter`) and read back from memory until flushed, so a crawl sees its own writes. Records are read
 * on demand: memory holds nothing per page. Any number of runs may share the database; SQLite serialises writers.
 */
export class PagesRepo {
  private readonly loader: PageLoader;
  private readonly writer: PageWriter;
  private readonly touched = new WeakSet<PageRecord>(); // records revalidated by a touch: nothing to write
  private readonly inflight = new Map<string, Promise<PageRecord | null>>();
  private readonly sitemaps = new Map<string, Promise<string[]>>(); // this run only: a sitemap is a handful of requests

  /** Distinct pages (and known 404s) in the store when it was opened. */
  pages = 0;

  constructor(private readonly prisma: Prisma, lists: ListDirectory, private readonly readOnly = false) {
    this.loader = new PageLoader(prisma);
    this.writer = new PageWriter(prisma, lists);
  }

  async init(): Promise<this> {
    // ids are never reused (AUTOINCREMENT) and a replaced page keeps its row, so the highest id is the page count
    const [r] = await this.prisma.$queryRaw<{ n: bigint | number | null }[]>`SELECT MAX(id) AS n FROM pages`;
    this.pages = num(r?.n ?? 0);
    return this;
  }

  private async entry(mode: Mode, key: string): Promise<Entry | undefined> {
    const p = this.writer.peek(mode, key);
    if (p) return { at: p.at, gone: p.gone, rec: p.rec };
    const e = await this.loader.get(mode, key);
    const t = this.writer.peekTouch(mode, key);
    if (e && t !== undefined && t > e.at) return { ...e, at: t, rec: e.rec && { ...e.rec, at: t } };
    return e;
  }

  /** When the stored copy of a page was fetched; undefined if the store has none. */
  async has(mode: Mode, key: string): Promise<number | undefined> {
    return (await this.entry(mode, key))?.at;
  }

  /** The stored copy of a page, whatever its age (undefined if none, or if it is a known 404). */
  async getRecord(mode: Mode, key: string): Promise<PageRecord | undefined> {
    return (await this.entry(mode, key))?.rec;
  }

  private add(row: PageRow): void {
    if (this.readOnly) throw new Error('the database is open read-only');
    this.writer.add(row);
  }

  /** Stores `rec`, replacing an older copy; a copy at least as new as `cutoff` stays (a landing page, requested anyway). */
  async putRecord(who: Provenance, mode: Mode, key: string, rec: PageRecord, cutoff = Infinity): Promise<void> {
    const e = await this.entry(mode, key);
    if (!e || e.at < cutoff) this.add({ mode, key, at: rec.at, gone: false, rec, who });
  }

  markGone(who: Provenance, mode: Mode, key: string, at = Date.now()): void {
    this.add({ mode, key, at, gone: true, who });
  }

  /** A view of the store for one crawl: what it stores is credited to `who`. */
  view(who: Provenance): PagesView {
    const repo = this;
    return {
      get pages() { return repo.pages; },
      withSite: (site) => repo.view({ ...who, site }),
      get: (mode, key) => repo.getRecord(mode, key),
      put: (mode, key, rec, cutoff = Infinity) => repo.putRecord(who, mode, key, rec, cutoff),
      markGone: (mode, key, at = Date.now()) => repo.markGone(who, mode, key, at),
      load: (mode, key, cutoff, fetch) => repo.loadRecord(who, mode, key, cutoff, fetch),
      sitemap: (origin, load, complete) => repo.sitemap(origin, load, complete),
    };
  }

  /**
   * The page for `key`: from the store when its copy is not older than `cutoff`, from a fetch another site has
   * under way right now (waited for), or from `fetch`, whose result is stored. `fetch` gets the older copy of a
   * stale page, to revalidate it:
   * - the server sent new content (200): the new record replaces the old copy;
   * - the server said "not modified" (304, `NOT_MODIFIED`): the old record stays as it is and only its
   *   fetch time becomes now (`touch`), so nothing is copied.
   * `reused` says the page did not come from `fetch`. A page nobody could fetch is null (sites that waited on a
   * failed fetch try it themselves); 'gone' is a 404/410.
   */
  async loadRecord(who: Provenance, mode: Mode, key: string, cutoff: number, fetch: Fetch): Promise<Loaded> {
    const id = idOf(mode, key);
    let stale: Entry | undefined;
    for (;;) {
      const e = await this.entry(mode, key);
      if (e && e.at >= cutoff) {
        if (e.gone) return 'gone';
        if (e.rec) return { rec: e.rec, reused: true };
      }
      // No await between this check and the `inflight.set` below: two sites asking for one page never both fetch it.
      const flying = this.inflight.get(id);
      if (!flying) { stale = e; break; }
      const rec = await flying;
      if (rec) return { rec, reused: true };
    }
    const old = stale && !stale.gone ? stale.rec : undefined;
    const p = fetch(old).then((r) => (r === NOT_MODIFIED ? (old ? this.revalidated(mode, key, old) : null) : r));
    this.inflight.set(id, p.catch(() => null)); // a crash in this fetch must not reject the sites waiting on it
    try {
      const rec = await p;
      if (!rec) {
        const e = await this.entry(mode, key);
        return e?.gone && e.at >= cutoff ? 'gone' : null;
      }
      if (!this.touched.delete(rec)) this.add({ mode, key, at: rec.at, gone: false, rec, who });
      return { rec, reused: false };
    } finally {
      this.inflight.delete(id);
    }
  }

  /** The server confirmed the stored copy is current: the same page with today's time, which is all that is written. */
  private revalidated(mode: Mode, key: string, old: PageRecord): PageRecord {
    if (this.readOnly) throw new Error('the database is open read-only');
    const rec = { ...old, at: Date.now() };
    this.writer.touch(mode, key, rec.at);
    this.touched.add(rec);
    return rec;
  }

  /**
   * Stored pages, and those fetched before `cutoff` (epoch ms; null = all of them), per mode and how many are known
   * 404s. One pass over the table (fetched_at has no index), so a 5 GB database takes a few minutes.
   */
  async count(cutoff: number | null): Promise<{ stored: PageCount; matching: PageCount }> {
    await this.writer.flush();
    const cut = cutoff ?? Number.MAX_SAFE_INTEGER;
    const rows = await this.prisma.$queryRaw<CountRow[]>`SELECT mode, COUNT(*) AS n, SUM(gone) AS gone,
      SUM(fetched_at < ${cut}) AS m, SUM(gone AND fetched_at < ${cut}) AS mgone FROM pages GROUP BY mode`;
    const stored: PageCount = { http: 0, browser: 0, gone: 0, total: 0 };
    const matching: PageCount = { http: 0, browser: 0, gone: 0, total: 0 };
    for (const r of rows) {
      stored[r.mode] = num(r.n);
      stored.gone += num(r.gone ?? 0);
      stored.total += num(r.n);
      matching[r.mode] = num(r.m ?? 0);
      matching.gone += num(r.mgone ?? 0);
      matching.total += num(r.m ?? 0);
    }
    return { stored, matching };
  }

  /**
   * Deletes stored pages fetched before `cutoff` (epoch ms), or every page for null, in batches so the WAL stays
   * small. Only the page cache: site results, lists and run history are not touched. Returns the rows deleted.
   */
  async deleteOlderThan(cutoff: number | null, onBatch?: (deleted: number) => void, batch = 20_000): Promise<number> {
    if (this.readOnly) throw new Error('the database is open read-only');
    await this.writer.flush();
    let total = 0;
    for (;;) {
      const n = cutoff === null
        ? await this.prisma.$executeRaw`DELETE FROM pages WHERE id IN (SELECT id FROM pages LIMIT ${batch})`
        : await this.prisma.$executeRaw`DELETE FROM pages WHERE id IN (SELECT id FROM pages WHERE fetched_at < ${cutoff} LIMIT ${batch})`;
      total += n;
      if (n) onBatch?.(total);
      if (n < batch) return total;
    }
  }

  /** Writes the WAL back into the database file and rebuilds it (VACUUM), giving deleted pages' space back to the disk. */
  async compact(): Promise<void> {
    if (this.readOnly) throw new Error('the database is open read-only');
    await this.writer.flush();
    await this.prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)');
    await this.prisma.$executeRawUnsafe('VACUUM');
    await this.prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  /** An origin's sitemap URLs, requested once per run. A load that was cut short is not kept. */
  sitemap(origin: string, load: () => Promise<string[]>, complete: () => boolean): Promise<string[]> {
    let p = this.sitemaps.get(origin);
    if (!p) {
      p = load();
      this.sitemaps.set(origin, p);
      p.then(() => { if (!complete()) this.sitemaps.delete(origin); }, () => this.sitemaps.delete(origin));
    }
    return p;
  }

  /** Writes everything buffered. */
  flush(): Promise<void> {
    return this.writer.drain();
  }

  async close(): Promise<void> {
    await this.writer.drain();
  }
}
