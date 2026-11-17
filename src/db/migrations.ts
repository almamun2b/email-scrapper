import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../paths.js';
import type { Prisma } from './client.js';

/**
 * Applies prisma/migrations/*\/migration.sql the way `prisma migrate deploy` does (same `_prisma_migrations` table
 * and checksums, so the Prisma CLI sees the result as its own), through the run's own Prisma client, so the CLI is
 * not needed at run time. (A second, separate better-sqlite3 handle on the same file is avoided on purpose: mixing
 * a closed bare handle with the driver adapter's makes Node abort at random in the addon's destructor.)
 */
export const MIGRATIONS_DIR = path.join(ROOT, 'prisma', 'migrations');

const LEDGER = `CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "checksum" TEXT NOT NULL,
  "finished_at" DATETIME,
  "migration_name" TEXT NOT NULL,
  "logs" TEXT,
  "rolled_back_at" DATETIME,
  "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
  "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
)`;

export function migrationNames(dir = MIGRATIONS_DIR): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'migration.sql'))).map((e) => e.name).sort();
}

type Queryable = Pick<Prisma, '$queryRawUnsafe'>;

async function appliedNames(db: Queryable): Promise<Set<string>> {
  const ledger = await db.$queryRawUnsafe<unknown[]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'");
  if (!ledger.length) return new Set();
  const rows = await db.$queryRawUnsafe<{ migration_name: string }[]>('SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL');
  return new Set(rows.map((r) => r.migration_name));
}

/** Migrations in prisma/migrations that the database has not applied yet. */
export async function pendingMigrations(db: Queryable, dir = MIGRATIONS_DIR): Promise<string[]> {
  const done = await appliedNames(db);
  return migrationNames(dir).filter((n) => !done.has(n));
}

/** The statements of a migration file: comment lines dropped, split at a semicolon that ends a line. */
export function statementsOf(sql: string): string[] {
  const text = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  return text.split(/;[ \t]*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);
}

/** Applies every pending migration, each in one transaction. Returns the names applied. */
export async function applyMigrations(prisma: Prisma, dir = MIGRATIONS_DIR): Promise<string[]> {
  const applied: string[] = [];
  await prisma.$executeRawUnsafe(LEDGER);
  for (const name of migrationNames(dir)) {
    const sql = fs.readFileSync(path.join(dir, name, 'migration.sql'), 'utf8');
    await prisma.$transaction(async (tx) => {
      const done = await appliedNames(tx);
      if (done.has(name)) return; // another run got here first
      for (const stmt of statementsOf(sql)) await tx.$executeRawUnsafe(stmt);
      await tx.$executeRawUnsafe(
        'INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, applied_steps_count) VALUES (?, ?, ?, current_timestamp, 1)',
        randomUUID(), createHash('sha256').update(sql).digest('hex'), name,
      );
      applied.push(name);
    });
  }
  return applied;
}
