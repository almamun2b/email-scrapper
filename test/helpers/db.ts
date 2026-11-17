import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/db/open.js';

/** A fresh, migrated database in its own temp folder (the folder is the results dir: db/scraper.db inside). */
export async function openTestDb(): Promise<{ db: Db; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-db-'));
  return { db: await Db.open(dir), dir };
}

/** The list.end / unique.end / filter.end events written so far, in the shape of the old run history. */
export async function events(db: Db, type: 'list.end' | 'unique.end' | 'filter.end'): Promise<Record<string, any>[]> {
  if (type === 'list.end') {
    const rows = await db.prisma.listRun.findMany({ where: { endedAt: { not: null } }, orderBy: { id: 'asc' }, include: { list: { include: { category: true } } } });
    return rows.map((r) => ({ type, run: r.runId, cat: r.list.category.name, list: r.list.name, generation: r.generation, status: r.status, mode: r.endMode, counts: r.counts, reasons: r.reasons, csv: r.csv, text: r.summary }));
  }
  const rows = await db.prisma.outputRun.findMany({ where: { kind: type === 'unique.end' ? 'unique' : 'filter' }, orderBy: { id: 'asc' } });
  return rows.map((r) => ({ type, run: r.runId, cat: r.categoryName, label: r.label, csv: r.csv, text: r.summary, ...((r.stats ?? {}) as object) }));
}
