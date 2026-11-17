import { Prisma as P } from '../generated/prisma/client.js';
import { log } from '../logger.js';
import { packLinks } from './codec.js';
import type { Prisma } from './client.js';
import type { ListDirectory } from './lists.js';
import type { Mode, PageRecord, Provenance } from './pages-repo.js';

/** The host part of a page key (`example.com/a?b` -> `example.com`). */
export const hostOfKey = (key: string) => key.split(/[/?]/, 1)[0];
export const idOf = (mode: Mode, key: string) => `${mode}\0${key}`;

/** One page (or known 404) waiting to be written. */
export interface PageRow {
  mode: Mode;
  key: string;
  at: number;
  gone: boolean;
  rec?: PageRecord;
  who: Provenance;
}

const FLUSH_MS = 250;
const FLUSH_OPS = 500;
const ROWS_PER_STATEMENT = 100; // 14 values each: far below SQLite's 32766 bound variables

/**
 * Writes pages to SQLite in batches. A crawl produces hundreds of small writes a second; one transaction per
 * flush (every 250 ms or 500 pages) turns them into a few multi-row upserts. Until a page is flushed it is
 * served from memory (`peek`), so a crawl always reads its own writes. The newest copy of a page wins: an upsert
 * only replaces a row that is not newer.
 */
export class PageWriter {
  private pending = new Map<string, PageRow>();
  private inFlight = new Map<string, PageRow>();
  private touches = new Map<string, { mode: Mode; key: string; at: number }>();
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  written = 0;

  constructor(private readonly prisma: Prisma, private readonly lists: ListDirectory) {}

  peek(mode: Mode, key: string): PageRow | undefined {
    const id = idOf(mode, key);
    return this.pending.get(id) ?? this.inFlight.get(id);
  }

  peekTouch(mode: Mode, key: string): number | undefined {
    return this.touches.get(idOf(mode, key))?.at;
  }

  add(row: PageRow): void {
    const id = idOf(row.mode, row.key);
    this.pending.set(id, row);
    this.touches.delete(id); // the row carries its own time
    this.schedule();
  }

  /** The server confirmed the stored copy is current: only its time changes. */
  touch(mode: Mode, key: string, at: number): void {
    const id = idOf(mode, key);
    const p = this.pending.get(id);
    if (p) {
      p.at = at;
      if (p.rec) p.rec = { ...p.rec, at };
    } else {
      this.touches.set(id, { mode, key, at });
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.pending.size + this.touches.size >= FLUSH_OPS) {
      void this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, FLUSH_MS);
      this.timer.unref();
    }
  }

  /** Writes what is waiting. Flushes never overlap; the returned promise resolves when this one's batch is on disk. */
  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.chain = this.chain.then(() => this.flushNow());
    return this.chain;
  }

  private async flushNow(): Promise<void> {
    if (!this.pending.size && !this.touches.size) return;
    this.inFlight = this.pending;
    this.pending = new Map();
    const touches = [...this.touches.values()];
    this.touches = new Map();
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await this.write([...this.inFlight.values()], touches);
          break;
        } catch (err) {
          if (attempt >= 2) {
            log.error({ err, pages: this.inFlight.size }, `could not store ${this.inFlight.size} fetched page(s); they will be fetched again`);
            break;
          }
          log.warn({ err }, 'writing pages failed; trying once more');
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    } finally {
      this.inFlight = new Map();
    }
  }

  /** Waits until everything added so far is written. */
  async drain(): Promise<void> {
    while (this.pending.size || this.touches.size || this.inFlight.size) await this.flush();
    await this.chain;
  }

  private async write(rows: PageRow[], touches: { mode: Mode; key: string; at: number }[]): Promise<void> {
    const listIds = await resolveListIds(this.lists, rows); // before the transaction: it holds the connection
    await this.prisma.$transaction(async (tx) => {
      await upsertPages(tx, listIds, rows);
      for (const t of touches) await tx.$executeRaw`UPDATE pages SET fetched_at = ${t.at} WHERE mode = ${t.mode} AND page_key = ${t.key} AND fetched_at < ${t.at}`;
    });
    this.written += rows.length;
  }
}

/** The list ids of the lists these pages came from, created when new. Done before a transaction opens (a transaction holds the connection). */
export async function resolveListIds(lists: ListDirectory, rows: PageRow[]): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const r of rows) {
    if (r.who.cat === null || r.who.list === null) continue;
    const key = `${r.who.cat}\0${r.who.list}`;
    if (!ids.has(key)) ids.set(key, await lists.ensure(r.who.cat, r.who.list));
  }
  return ids;
}

/** Inserts or replaces pages in multi-row statements; a row is replaced only by one at least as new. Also used by the importer. */
export async function upsertPages(db: Pick<Prisma, '$executeRaw'>, listIds: Map<string, number>, rows: PageRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    const chunk = rows.slice(i, i + ROWS_PER_STATEMENT);
    const values: P.Sql[] = [];
    for (const r of chunk) {
      const listId = r.who.cat !== null && r.who.list !== null ? listIds.get(`${r.who.cat}\0${r.who.list}`) ?? null : null;
      const rec = r.rec;
      values.push(P.sql`(${r.mode}, ${r.key}, ${hostOfKey(r.key)}, ${r.at}, ${r.gone ? 1 : 0}, ${rec?.url ?? null}, ${rec?.title ?? null}, ${rec?.etag ?? null}, ${rec?.lastModified ?? null}, ${rec ? JSON.stringify(rec.emails ?? []) : null}, ${rec ? packLinks(rec.links) : null}, ${listId}, ${r.who.site ?? null}, ${r.who.run ?? null})`);
    }
    await db.$executeRaw`INSERT INTO pages (mode, page_key, host, fetched_at, gone, url, title, etag, last_modified, emails, links, list_id, site, run_id)
      VALUES ${P.join(values)}
      ON CONFLICT (mode, page_key) DO UPDATE SET host = excluded.host, fetched_at = excluded.fetched_at, gone = excluded.gone, url = excluded.url,
        title = excluded.title, etag = excluded.etag, last_modified = excluded.last_modified, emails = excluded.emails, links = excluded.links,
        list_id = excluded.list_id, site = excluded.site, run_id = excluded.run_id
      WHERE excluded.fetched_at >= pages.fetched_at`;
  }
}
