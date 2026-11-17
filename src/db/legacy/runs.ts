import { scanLines } from './jsonl.js';

/** Read-only access to the old results/db/run-history.jsonl, for the importer only. */

export interface LegacyRunEvent {
  type: string;
  run: string;
  at?: number;
  [field: string]: unknown;
}

/** An event under its current field names, whichever version wrote it (version 1 used v, t, a, g). */
export function runEventFields(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw.version !== undefined || raw.v === undefined) return raw;
  const out: Record<string, unknown> = {};
  const names: Record<string, string> = { v: 'version', t: 'type', a: 'at', g: 'generation' };
  for (const [k, v] of Object.entries(raw)) out[names[k] ?? k] = v;
  return out;
}

/** Calls `cb` for every complete event, in file order. */
export function scanRunEvents(file: string, cb: (ev: LegacyRunEvent) => void, from = 0): number {
  return scanLines(file, from, (data, s, e) => {
    try {
      const ev = runEventFields(JSON.parse(data.toString('utf8', s, e))) as unknown as LegacyRunEvent;
      if (ev && typeof ev.type === 'string') cb(ev);
    } catch { /* unfinished or damaged */ }
  });
}
