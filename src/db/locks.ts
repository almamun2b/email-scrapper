import os from 'node:os';
import { pidAlive } from './pid.js';
import type { Prisma } from './client.js';
import type { ListDirectory } from './lists.js';

export class LockedError extends Error {}

const HOST = os.hostname();
const FOREIGN_LOCK_MS = 6 * 3_600_000; // a lock taken on another machine can't be checked: it expires after this

interface LockRow { list_id: bigint | number; run_id: string; pid: bigint | number; hostname: string; acquired_at: bigint | number }

/** Whether the process behind a lock row can still be running. */
function alive(l: { pid: number; hostname: string; at: number }): boolean {
  if (l.hostname === HOST) return l.pid === process.pid || pidAlive(l.pid);
  return Date.now() - l.at < FOREIGN_LOCK_MS;
}

/**
 * One run per list at a time (table `list_locks`, replacing the PID files). Taking a lock is one atomic INSERT; a
 * lock left by a process that is gone is taken over with a compare-and-swap, so two runs can't both win it.
 * Different lists never contend, and nothing here limits how many runs share the database.
 */
export class ListLocks {
  private readonly held = new Map<string, () => Promise<void>>();

  constructor(private readonly prisma: Prisma, private readonly lists: ListDirectory, private readonly run: () => string) {}

  /** Takes the lock or throws LockedError if another live run holds it. Returns the release function. */
  async acquire(cat: string, list: string): Promise<() => Promise<void>> {
    const key = `${cat}.${list}`;
    const mine = this.held.get(key);
    if (mine) return mine;
    const listId = await this.lists.ensure(cat, list);
    const now = Date.now();
    for (let attempt = 0; attempt < 5; attempt++) {
      const inserted = await this.prisma.$executeRaw`INSERT INTO list_locks (list_id, run_id, pid, hostname, acquired_at) VALUES (${listId}, ${this.run()}, ${process.pid}, ${HOST}, ${now}) ON CONFLICT (list_id) DO NOTHING`;
      if (inserted === 1) break;
      const [cur] = await this.prisma.$queryRaw<LockRow[]>`SELECT list_id, run_id, pid, hostname, acquired_at FROM list_locks WHERE list_id = ${listId}`;
      if (!cur) continue; // released in between: try again
      const pid = Number(cur.pid), at = Number(cur.acquired_at);
      if (pid !== process.pid && alive({ pid, hostname: cur.hostname, at })) {
        throw new LockedError(`${key} is in use by another run (pid ${pid}${cur.hostname === HOST ? '' : ` on ${cur.hostname}`}); wait for it or kill it first`);
      }
      const took = await this.prisma.$executeRaw`UPDATE list_locks SET run_id = ${this.run()}, pid = ${process.pid}, hostname = ${HOST}, acquired_at = ${now} WHERE list_id = ${listId} AND pid = ${pid} AND acquired_at = ${at}`;
      if (took === 1) break;
      if (attempt === 4) throw new LockedError(`${key}: could not take the lock (another run is taking it over)`);
    }
    const release = async () => {
      this.held.delete(key);
      await this.prisma.$executeRaw`DELETE FROM list_locks WHERE list_id = ${listId} AND pid = ${process.pid}`;
    };
    this.held.set(key, release);
    return release;
  }

  /** The PID of another live run working on a list, if any (for --dry-run). */
  async holder(cat: string, list: string): Promise<number | undefined> {
    const listId = await this.lists.find(cat, list);
    if (listId === undefined) return undefined;
    const [cur] = await this.prisma.$queryRaw<LockRow[]>`SELECT list_id, run_id, pid, hostname, acquired_at FROM list_locks WHERE list_id = ${listId}`;
    return cur && alive({ pid: Number(cur.pid), hostname: cur.hostname, at: Number(cur.acquired_at) }) ? Number(cur.pid) : undefined;
  }

  /** Locks left by runs that are gone, as `<category>/<list> (pid)`. */
  async stale(): Promise<{ list: string; pid: number }[]> {
    const rows = await this.prisma.$queryRaw<(LockRow & { cat: string; list: string })[]>`
      SELECT k.list_id, k.run_id, k.pid, k.hostname, k.acquired_at, c.name AS cat, l.name AS list
      FROM list_locks k JOIN lists l ON l.id = k.list_id JOIN categories c ON c.id = l.category_id`;
    return rows.filter((r) => !alive({ pid: Number(r.pid), hostname: r.hostname, at: Number(r.acquired_at) })).map((r) => ({ list: `${r.cat}/${r.list}`, pid: Number(r.pid) }));
  }

  /** Locks held by runs that are still alive (another process): `<category>/<list>`, the PID, the run id and when it was taken (epoch ms). */
  async live(): Promise<{ list: string; pid: number; run: string; at: number }[]> {
    const rows = await this.prisma.$queryRaw<(LockRow & { cat: string; list: string })[]>`
      SELECT k.list_id, k.run_id, k.pid, k.hostname, k.acquired_at, c.name AS cat, l.name AS list
      FROM list_locks k JOIN lists l ON l.id = k.list_id JOIN categories c ON c.id = l.category_id`;
    return rows.filter((r) => Number(r.pid) !== process.pid && alive({ pid: Number(r.pid), hostname: r.hostname, at: Number(r.acquired_at) })).map((r) => ({ list: `${r.cat}/${r.list}`, pid: Number(r.pid), run: r.run_id, at: Number(r.acquired_at) }));
  }

  async releaseAll(): Promise<void> {
    for (const release of [...this.held.values()]) await release();
  }
}
