import fs from 'node:fs';
import { hashOf, HashIndex, type IndexEntry } from './hash-index.js';
import { parseHead, readAt, scanLines, scanLinesAsync } from './jsonl.js';
import type { Mode, PageRecord } from '../pages-repo.js';
import { log } from '../../logger.js';

/**
 * Read-only access to the old results/db/pages.jsonl + pages.idx, for the importer and the verifier only.
 * (The JSON-lines store itself is retired: pages live in SQLite now. See docs/db-schema.md.)
 */

const BODY = Buffer.from(',"page":');
const LEGACY_BODY = Buffer.from(',"d":'); // version 1 names: v, k, m, a, d
const AVG_RECORD_BYTES = 1500;

const idOf = (mode: Mode, key: string) => `${mode}\0${key}`;
const headOf = (mode: Mode, key: string) => `{"version":2,"pageKey":${JSON.stringify(key)},"mode":"${mode}","fetchedAt":`;
const legacyHeadOf = (mode: Mode, key: string) => `{"v":1,"k":${JSON.stringify(key)},"m":"${mode}","a":`;

/** The identifiers of a record's head in either version, or undefined if it isn't a page record. */
export function pageHead(h: Record<string, unknown> | null): { mode: Mode; key: string; at: number; gone: boolean } | undefined {
  if (!h) return undefined;
  const key = h.pageKey ?? h.k, mode = h.mode ?? h.m, at = h.fetchedAt ?? h.a;
  if (typeof key !== 'string' || (mode !== 'http' && mode !== 'browser') || typeof at !== 'number') return undefined;
  return { mode, key, at, gone: h.gone === 1 };
}

export interface LegacyPage {
  mode: Mode;
  key: string;
  at: number;
  gone: boolean;
  host: string | null;
  cat: string | null;
  list: string | null;
  site: string | null;
  run: string | null;
  rec?: PageRecord;
  offset: number;
}

const str = (v: unknown) => (typeof v === 'string' ? v : null);

export class LegacyPages {
  private idx: HashIndex;
  private readFd: number | null = null;
  private readonly size: number;

  constructor(private readonly files: { data: string; index: string }) {
    this.size = fs.statSync(files.data).size;
    this.idx = HashIndex.open(files.index, Math.ceil(this.size / AVG_RECORD_BYTES));
    this.catchUp();
  }

  get count(): number { return this.idx.count; }
  get bytes(): number { return this.size; }

  private catchUp(): void {
    const from = this.idx.fresh ? 0 : this.idx.indexedBytes;
    if (from > this.size) {
      this.idx.close();
      fs.rmSync(this.files.index, { force: true });
      this.idx = HashIndex.open(this.files.index, Math.ceil(this.size / AVG_RECORD_BYTES));
      return this.catchUp();
    }
    if (from >= this.size) return;
    log.info({ bytes: this.size - from }, 'indexing the old page file (pages.idx is missing or behind)');
    const end = scanLines(this.files.data, from, (data, s, e, off) => {
      if (data[e - 1] !== 0x7d) return;
      const h = pageHead(parseHead(data, s, e, [BODY, LEGACY_BODY]));
      if (!h) return;
      this.idx.set(hashOf(idOf(h.mode, h.key)), { offset: off, length: e - s, at: h.at, gone: h.gone }, (x) => this.isRecordOf(x, h.mode, h.key));
    });
    this.idx.flush(end);
  }

  private readBytes(offset: number, length: number): Buffer | undefined {
    try {
      this.readFd ??= fs.openSync(this.files.data, 'r');
      return readAt(this.readFd, offset, length);
    } catch {
      return undefined;
    }
  }

  private isRecordOf(x: IndexEntry, mode: Mode, key: string): boolean {
    const heads = [headOf(mode, key), legacyHeadOf(mode, key)].map((h) => Buffer.from(h));
    const buf = this.readBytes(x.offset, Math.min(x.length, Math.max(...heads.map((h) => h.length))));
    return !!buf && heads.some((h) => buf.length >= h.length && buf.subarray(0, h.length).equals(h));
  }

  /** The index entry of the live record of a page. */
  entry(mode: Mode, key: string): IndexEntry | undefined {
    return this.idx.get(hashOf(idOf(mode, key)), (x) => this.isRecordOf(x, mode, key));
  }

  /**
   * Calls `cb` for the live record of every page, in file order, from byte `from`; returns the offset reached.
   * Superseded and damaged lines are skipped. `cb` also gets the offset of the next line, to checkpoint progress.
   */
  async scanLive(from: number, cb: (p: LegacyPage, next: number) => Promise<void> | void, tally?: { lines: number; superseded: number; damaged: number }, onLine?: (next: number) => Promise<void> | void): Promise<number> {
    return scanLinesAsync(this.files.data, from, async (data, s, e, off, next) => {
      if (tally) tally.lines++;
      const raw = data[e - 1] === 0x7d ? parseHead(data, s, e, [BODY, LEGACY_BODY]) : null;
      const h = pageHead(raw);
      if (!raw || !h) { if (tally) tally.damaged++; await onLine?.(next); return; }
      const live = this.entry(h.mode, h.key);
      if (!live || live.offset !== off) { if (tally) tally.superseded++; await onLine?.(next); return; }
      let rec: PageRecord | undefined;
      if (!h.gone) {
        try {
          const line = JSON.parse(data.toString('utf8', s, e)) as { page?: PageRecord; d?: PageRecord };
          rec = line.page ?? line.d;
        } catch { /* a damaged body */ }
        if (!rec) { if (tally) tally.damaged++; await onLine?.(next); return; }
        rec = { ...rec, at: h.at }; // the head holds the time (a 304 rewrites it there)
      }
      await cb({ mode: h.mode, key: h.key, at: h.at, gone: h.gone, host: str(raw.host), cat: str(raw.cat), list: str(raw.list), site: str(raw.site), run: str(raw.run), rec, offset: off }, next);
      await onLine?.(next);
    });
  }

  close(): void {
    this.idx.close();
    if (this.readFd !== null) fs.closeSync(this.readFd);
    this.readFd = null;
  }
}
