import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { log } from '../logger.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { applyMigrations, pendingMigrations } from './migrations.js';

export type Prisma = PrismaClient;

const SLOW_QUERY_MS = 250;

export interface ClientOptions {
  /** Never writes: the file is not created, migrated or tuned. */
  readOnly?: boolean;
}

/**
 * A Prisma client over one SQLite file (better-sqlite3 driver adapter, DateTime stored as epoch ms), tuned for a
 * crawler that writes constantly while reading: WAL (readers never block the writer, other processes can read),
 * NORMAL sync (a crash can lose the last moments but never corrupts), a long busy timeout for the rare writer
 * collision between two runs, a large page cache and memory-mapped reads for the big pages table.
 * Pending migrations are applied first (this is what `prisma migrate deploy` does, without needing the CLI).
 */
export async function createPrisma(file: string, opts: ClientOptions = {}): Promise<Prisma> {
  const adapter = new PrismaBetterSqlite3({ url: `file:${file}`, timeout: 15_000 }, { timestampFormat: 'unixepoch-ms' });
  const prisma = new PrismaClient({ adapter, log: [{ emit: 'event', level: 'warn' }, { emit: 'event', level: 'error' }, { emit: 'event', level: 'query' }] });
  prisma.$on('warn', (e) => log.warn({ prisma: e.message }, 'prisma warning'));
  prisma.$on('error', (e) => log.error({ prisma: e.message }, 'prisma error'));
  prisma.$on('query', (e) => { if (e.duration >= SLOW_QUERY_MS) log.debug({ ms: e.duration, query: e.query.slice(0, 300) }, 'slow query'); });
  const pragmas = opts.readOnly
    ? ['busy_timeout = 15000', 'cache_size = -262144', 'mmap_size = 1073741824', 'temp_store = MEMORY']
    : ['journal_mode = WAL', 'synchronous = NORMAL', 'busy_timeout = 15000', 'foreign_keys = ON', 'temp_store = MEMORY', 'cache_size = -262144', 'mmap_size = 1073741824', 'wal_autocheckpoint = 4000'];
  for (const p of pragmas) await prisma.$queryRawUnsafe(`PRAGMA ${p}`);
  if (!opts.readOnly && (await pendingMigrations(prisma)).length) {
    const applied = await applyMigrations(prisma);
    if (applied.length) log.info({ migrations: applied }, `database ${file}: applied ${applied.length} migration(s)`);
  }
  return prisma;
}

/** Called when a run is done with the client: lets SQLite refresh its statistics, folds the WAL into the file, disconnects. */
export async function closePrisma(prisma: Prisma, opts: ClientOptions = {}): Promise<void> {
  try {
    if (!opts.readOnly) {
      await prisma.$queryRawUnsafe('PRAGMA optimize');
      await prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(PASSIVE)');
    }
  } catch (err) {
    log.warn({ err }, 'database close: could not run the final PRAGMAs');
  } finally {
    await prisma.$disconnect();
  }
}
