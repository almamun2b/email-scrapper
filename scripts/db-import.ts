/**
 * Imports the old JSON-lines database (results/db/pages.jsonl, sites.jsonl, run-history.jsonl) into SQLite
 * (results/db/scraper.db). The old files are only read, never changed. Run it with no scrape running; running it
 * again carries on where an interrupted import stopped, or imports only what was appended since.
 *
 *   npm run db:import
 *   npm run db:import -- --only=history,sites     (any of history, sites, pages)
 *
 * Then `npm run db:verify` checks the result against the old files.
 */
import { Db } from '../src/db/open.js';
import { importJsonl } from '../src/db/importer.js';
import { dbFiles, OUT_DIR } from '../src/paths.js';

const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',').filter(Boolean) as ('history' | 'sites' | 'pages')[] | undefined;
const db = await Db.open(OUT_DIR, {}, () => 'import');
try {
  const live = (await db.prisma.listLock.count());
  if (live) console.log(`note: ${live} list lock(s) exist; make sure no scrape is running`);
  const report = await importJsonl(db, dbFiles(OUT_DIR), { only });
  console.log(JSON.stringify(report, null, 2));
} finally {
  await db.close();
}
