import type { SiteResult } from '../../crawler.js';
import { scanLines } from './jsonl.js';

/** Read-only access to the old results/db/sites.jsonl, for the importer and the verifier only. */

export interface LegacySiteRow {
  type: 'site' | 'drop';
  cat: string;
  list: string;
  generation: number;
  run: string;
  writtenAt: number;
  site: string;
  result?: SiteResult;
}

/** A row's fields under their current names, whichever version wrote it (version 1 used v, t, g, a, r). */
export function siteRowFields(h: Record<string, unknown>): Record<string, unknown> {
  if (h.version !== undefined || h.v === undefined) return h;
  const { v, t, g, a, r, ...rest } = h;
  return { version: v, type: t, ...rest, generation: g, writtenAt: a, ...(r !== undefined ? { result: r } : {}) };
}

/** Calls `cb` for every complete record, in file order. */
export function scanSiteRows(file: string, cb: (row: LegacySiteRow, offset: number) => void, from = 0): number {
  return scanLines(file, from, (data, s, e, off) => {
    if (data[e - 1] !== 0x7d) return; // cut off
    try {
      const row = siteRowFields(JSON.parse(data.toString('utf8', s, e))) as unknown as LegacySiteRow;
      if (typeof row.cat === 'string' && typeof row.list === 'string' && typeof row.site === 'string' && typeof row.generation === 'number') cb(row, off);
    } catch { /* damaged */ }
  });
}

/** The current rows of every list as the old store defined them: the newest generation, last row per site, drops removed. */
export function currentSiteRows(file: string): Map<string, { generation: number; sites: Map<string, SiteResult> }> {
  const lists = new Map<string, { generation: number; sites: Map<string, SiteResult> }>();
  scanSiteRows(file, (row) => {
    const key = `${row.cat}\0${row.list}`;
    let l = lists.get(key);
    if (!l || row.generation > l.generation) lists.set(key, (l = { generation: row.generation, sites: new Map() }));
    if (row.generation < l.generation) return;
    if (row.type === 'drop') l.sites.delete(row.site);
    else if (row.result) l.sites.set(row.site, row.result);
  });
  return lists;
}
