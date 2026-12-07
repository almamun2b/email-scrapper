import { Prisma as P } from '../generated/prisma/client.js';
import { json, num } from './codec.js';
import type { Prisma } from './client.js';
import type { ListDirectory } from './lists.js';

/**
 * Events of the run history. Every event has `type`, `run` (the run's id; `legacy` for history imported from the
 * old per-category logs) and optionally `at` (epoch ms):
 *
 * - `run.start`  `{pid, argv, options, node}`            - a scrape or output command started
 * - `run.end`    `{durationMs, failedFiles}`
 * - `list.start` `{cat, list, generation, mode, sites, resumed, fresh}` - a list began (or resumed) being processed
 * - `list.end`   `{cat, list, generation, status, mode, durationMs, counts, reasons, csv, text}` - it finished; `text` is the summary block
 * - `filter.end` `{cat, list, csv, emails, kept, text}`  - a suffix-filtered CSV was written
 * - `unique.end` `{cat, label, csv, files, rowsRead, uniqueEmails, text}` - a combined unique list was written
 *
 * A list is interrupted exactly when its latest `list.start` has no `list.end` after it (a run that died, or hit an
 * error, never wrote it); the next plain run resumes it.
 */
export interface RunEvent {
  type: string;
  run: string;
  at?: number;
  [field: string]: unknown;
}

export interface ListStart {
  run: string;
  generation: number;
  at: number;
  legacy?: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null);
const jsonOf = (v: unknown) => (v === undefined || v === null ? P.DbNull : (v as P.InputJsonValue));

export class RunsRepo {
  constructor(private readonly prisma: Prisma, private readonly lists: ListDirectory, private readonly readOnly = false) {}

  private async ensureRun(run: string, at: number): Promise<void> {
    await this.prisma.run.upsert({ where: { id: run }, update: {}, create: { id: run, startedAt: new Date(at) } });
  }

  /** Records one event. */
  async append(ev: RunEvent): Promise<void> {
    if (this.readOnly) throw new Error('the database is open read-only');
    const at = ev.at ?? Date.now();
    const when = new Date(at);
    const run = ev.run;
    switch (ev.type) {
      case 'run.start': {
        const data = { pid: int(ev.pid), argv: jsonOf(ev.argv), options: jsonOf(ev.options), node: str(ev.node), startedAt: when };
        await this.prisma.run.upsert({ where: { id: run }, update: data, create: { id: run, ...data } });
        return;
      }
      case 'run.end': {
        await this.ensureRun(run, at);
        await this.prisma.run.update({ where: { id: run }, data: { endedAt: when, durationMs: int(ev.durationMs), failedFiles: int(ev.failedFiles) } });
        return;
      }
      case 'list.start': {
        await this.ensureRun(run, at);
        const listId = await this.lists.ensure(String(ev.cat), String(ev.list));
        await this.prisma.listRun.create({ data: {
          runId: run, listId, generation: int(ev.generation) ?? 1, mode: str(ev.mode), sites: int(ev.sites),
          resumed: !!ev.resumed, fresh: !!ev.fresh, startedAt: when, legacy: !!ev.legacy,
        } });
        return;
      }
      case 'list.end': {
        await this.ensureRun(run, at);
        const listId = await this.lists.ensure(String(ev.cat), String(ev.list));
        const end = {
          endedAt: when, status: str(ev.status), endMode: str(ev.mode), durationMs: int(ev.durationMs), csv: str(ev.csv),
          counts: jsonOf(ev.counts), reasons: jsonOf(ev.reasons), summary: str(ev.text),
        };
        const latest = await this.prisma.listRun.findFirst({ where: { listId }, orderBy: { id: 'desc' }, select: { id: true, endedAt: true } });
        if (latest && !latest.endedAt) {
          await this.prisma.listRun.update({ where: { id: latest.id }, data: end });
        } else { // no start before it (a summary rebuilt from stored results, or history imported without its start)
          const ms = int(ev.durationMs) ?? 0;
          await this.prisma.listRun.create({ data: { runId: run, listId, generation: int(ev.generation) ?? 1, mode: str(ev.mode), startedAt: new Date(at - ms), legacy: !!ev.legacy, ...end } });
        }
        return;
      }
      case 'filter.end':
      case 'unique.end': {
        await this.ensureRun(run, at);
        const cat = str(ev.cat);
        const listId = ev.type === 'filter.end' && cat !== null && str(ev.list) !== null ? await this.lists.ensure(cat, String(ev.list)) : null;
        const { type: _t, run: _r, at: _a, ts: _ts, version: _v, text, csv, label, cat: _c, list: _l, ...stats } = ev;
        await this.prisma.outputRun.create({ data: {
          runId: run, kind: ev.type === 'filter.end' ? 'filter' : 'unique', listId, categoryName: cat, label: str(label), csv: str(csv),
          stats: jsonOf(Object.keys(stats).length ? stats : null), summary: str(text), createdAt: when,
        } });
        return;
      }
      default:
        return; // an event type this version does not know: nothing to record
    }
  }

  /** The unfinished start of a list: its scrape was cut off and the next run resumes it. */
  async interrupted(cat: string, list: string): Promise<ListStart | undefined> {
    const listId = await this.lists.find(cat, list);
    if (listId === undefined) return undefined;
    const latest = await this.prisma.listRun.findFirst({ where: { listId }, orderBy: { id: 'desc' } });
    return latest && !latest.endedAt ? { run: latest.runId, generation: latest.generation, at: latest.startedAt.getTime(), ...(latest.legacy ? { legacy: true } : {}) } : undefined;
  }

  /**
   * Forgets the unfinished start `run` made of a list. A --retry-* / --new-only run that is stopped on a list that
   * was already finished calls this, so the list goes back to being finished instead of "interrupted" (which a
   * plain scrape would resume). Returns how many starts were removed.
   */
  async discardStart(run: string, cat: string, list: string): Promise<number> {
    if (this.readOnly) throw new Error('the database is open read-only');
    const listId = await this.lists.find(cat, list);
    if (listId === undefined) return 0;
    return (await this.prisma.listRun.deleteMany({ where: { runId: run, listId, endedAt: null } })).count;
  }

  /**
   * Lists whose latest start is unfinished although the list had finished before in that same generation: a retry
   * or --new-only run that was stopped (and perhaps resumed and stopped again by plain runs). `unfinished` counts
   * the starts after the last finish. A list that never finished (a first scrape cut off) is not here.
   */
  async stoppedAfterFinish(): Promise<{ cat: string; list: string; generation: number; finishedAt: number; unfinished: number }[]> {
    const out: { cat: string; list: string; generation: number; finishedAt: number; unfinished: number }[] = [];
    for (const o of await this.interruptedLists()) {
      const listId = await this.lists.find(o.cat, o.list);
      if (listId === undefined) continue;
      const fin = await this.prisma.listRun.findFirst({ where: { listId, generation: o.start.generation, endedAt: { not: null } }, orderBy: { id: 'desc' }, select: { id: true, endedAt: true } });
      if (!fin) continue;
      const unfinished = await this.prisma.listRun.count({ where: { listId, endedAt: null, id: { gt: fin.id } } });
      out.push({ cat: o.cat, list: o.list, generation: o.start.generation, finishedAt: fin.endedAt!.getTime(), unfinished });
    }
    return out;
  }

  /** Removes the unfinished starts after the list's last finish in `generation` (see `stoppedAfterFinish`). */
  async restoreFinished(cat: string, list: string, generation: number): Promise<number> {
    if (this.readOnly) throw new Error('the database is open read-only');
    const listId = await this.lists.find(cat, list);
    if (listId === undefined) return 0;
    const fin = await this.prisma.listRun.findFirst({ where: { listId, generation, endedAt: { not: null } }, orderBy: { id: 'desc' }, select: { id: true } });
    if (!fin) return 0;
    return (await this.prisma.listRun.deleteMany({ where: { listId, endedAt: null, id: { gt: fin.id } } })).count;
  }

  /** The generation of the list's latest start (0 if it never started). */
  async startedGeneration(cat: string, list: string): Promise<number> {
    const listId = await this.lists.find(cat, list);
    if (listId === undefined) return 0;
    const latest = await this.prisma.listRun.findFirst({ where: { listId }, orderBy: { id: 'desc' }, select: { generation: true } });
    return latest?.generation ?? 0;
  }

  /** Every list whose latest start is unfinished. */
  async interruptedLists(): Promise<{ cat: string; list: string; start: ListStart }[]> {
    const rows = await this.prisma.$queryRaw<{ cat: string; list: string; run: string; generation: bigint | number; at: bigint | number; legacy: bigint | number }[]>`
      SELECT c.name AS cat, l.name AS list, lr.run_id AS run, lr.generation AS generation, lr.started_at AS at, lr.legacy AS legacy
      FROM list_runs lr JOIN lists l ON l.id = lr.list_id JOIN categories c ON c.id = l.category_id
      WHERE lr.ended_at IS NULL AND lr.id = (SELECT MAX(id) FROM list_runs WHERE list_id = lr.list_id)
      ORDER BY c.name, l.name`;
    return rows.map((r) => ({ cat: r.cat, list: r.list, start: { run: r.run, generation: num(r.generation), at: num(r.at), ...(num(r.legacy) ? { legacy: true } : {}) } }));
  }

  /** The newest finished processing of every list: when it ended, how, and its counts (`uniqueEmails`, `failed`, ...). For `npm run status`. */
  async latestEnds(): Promise<{ cat: string; list: string; endedAt: number; status: string | null; counts: Record<string, number> | undefined; reasons: Record<string, number> | undefined }[]> {
    const rows = await this.prisma.$queryRaw<{ cat: string; list: string; ended_at: bigint | number; status: string | null; counts: unknown; reasons: unknown }[]>`
      SELECT c.name AS cat, l.name AS list, lr.ended_at AS ended_at, lr.status AS status, lr.counts AS counts, lr.reasons AS reasons
      FROM list_runs lr JOIN lists l ON l.id = lr.list_id JOIN categories c ON c.id = l.category_id
      WHERE lr.ended_at IS NOT NULL AND lr.id = (SELECT MAX(id) FROM list_runs WHERE list_id = lr.list_id AND ended_at IS NOT NULL)`;
    return rows.map((r) => ({ cat: r.cat, list: r.list, endedAt: num(r.ended_at), status: r.status, counts: json<Record<string, number>>(r.counts), reasons: json<Record<string, number>>(r.reasons) }));
  }

  /** What the given runs were started with (argv and options), by run id. */
  async runInfo(ids: string[]): Promise<Map<string, { pid: number | null; startedAt: number; argv: string[]; options: Record<string, unknown> }>> {
    const out = new Map<string, { pid: number | null; startedAt: number; argv: string[]; options: Record<string, unknown> }>();
    if (!ids.length) return out;
    const rows = await this.prisma.run.findMany({ where: { id: { in: ids } } });
    for (const r of rows) out.set(r.id, { pid: r.pid, startedAt: r.startedAt.getTime(), argv: Array.isArray(r.argv) ? (r.argv as string[]) : [], options: (r.options && typeof r.options === 'object' && !Array.isArray(r.options) ? r.options : {}) as Record<string, unknown> });
    return out;
  }

  /** The time of the newest run that finished, if any. */
  async lastRunEnd(): Promise<number | undefined> {
    const r = await this.prisma.run.findFirst({ where: { endedAt: { not: null } }, orderBy: { endedAt: 'desc' }, select: { endedAt: true } });
    return r?.endedAt?.getTime();
  }
}
