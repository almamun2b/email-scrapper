// First import so .env is loaded before paths.ts reads SCRAPER_RESULTS_DIR (ESM evaluates imports in order).
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pLimit from 'p-limit';
import type { LevelWithSilent } from 'pino';
import { DEFAULT_REVALIDATE_DAYS, parseArgs, rawFlag, RETRY_FLAGS, retryOptions, skipReason, suffixFilter, USAGE } from './cli.js';
import type { RetryFlags } from './cache.js';
import { ensureBrowser } from './browser.js';
import { closeBrowser, DEFAULT_OPTIONS, QUICK_OPTIONS, setHostConcurrency } from './crawler.js';
import { initFileLogging, installProcessHandlers, log, LOG_DIR, parseLevel, runId, withLogContext } from './logger.js';
import { setIgnoreRobotDisallow } from './robots.js';
import { lastAnswerAt, outageReason } from './netwatch.js';
import { discardedCount, isStopping, stopReason } from './stop.js';
import { categoryOf, compareInputs, fileLayout, findInputs, groupOf, IN_DIR, OUT_DIR, ROOT } from './paths.js';
import { describeFilter } from './filter.js';
import { LockedError } from './db/locks.js';
import { Db } from './db/open.js';
import { describe, filteredPath, filterFile, fmtDuration, previewFile, processFile, queueTurns, runUnique, staleState, type RunOptions } from './run.js';

let db: Db | undefined;

async function main() {
  const startedAt = Date.now();
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  // File logging starts before the other flags are validated, so a bad command line is logged too.
  let level: LevelWithSilent = 'info';
  let levelError: unknown;
  try {
    level = parseLevel(rawFlag(argv, 'log-level')) ?? parseLevel(process.env.LOG_LEVEL) ?? 'info';
  } catch (err) {
    levelError = err;
  }
  initFileLogging(level);
  if (levelError) throw levelError;
  const parsed = parseArgs(argv);
  const { flags, values, files: fileArgs } = parsed;
  const force = flags.has('force');
  const ignoreRobotDisallow = flags.has('ignore-robot-disallow');
  const retryOpts = retryOptions(parsed);
  const retry: RetryFlags | null = retryOpts.failed || retryOpts.rateLimited || retryOpts.budget || retryOpts.capped ? { ...retryOpts, ignoreRobotDisallow } : null;
  const summaryOnly = flags.has('summary-only'); // rebuild CSV + summary log from the cache, no scraping
  if (summaryOnly && retry) throw new Error(`--summary-only rebuilds outputs without crawling; it can't be used with --${RETRY_FLAGS.filter((f) => flags.has(f)).join(', --')}`);
  const parallelFiles = flags.has('parallel-files'); // several lists scrape at once, sharing one --concurrency pool
  if (parallelFiles && summaryOnly) throw new Error("--summary-only rebuilds outputs without crawling; it can't be used with --parallel-files");
  const includeInterrupted = flags.has('include-interrupted');
  if (includeInterrupted && !summaryOnly) throw new Error('--include-interrupted goes with --summary-only: it rebuilds the outputs of unfinished lists from their stored results');
  const newOnly = flags.has('new-only'); // keep the cache, scrape only the sites in the input that aren't in it
  if (newOnly && flags.has('force')) throw new Error("--new-only keeps the cache and --force scrapes everything again; use one");
  if (newOnly && summaryOnly) throw new Error("--summary-only rebuilds outputs without crawling; it can't be used with --new-only");
  setIgnoreRobotDisallow(ignoreRobotDisallow); // before anything can crawl; --unique never crawls and was rejected above
  const dryRun = flags.has('dry-run');
  const filter = suffixFilter(parsed) ?? undefined; // outputs only: every email is still scraped and stored
  const store = (db = await Db.open(OUT_DIR, { readOnly: dryRun }, () => runId));
  const beginRun = async (options: unknown) => { if (!dryRun) await store.runs.append({ type: 'run.start', run: runId, pid: process.pid, argv: process.argv.slice(2), options, node: process.version }); };
  if (flags.has('unique')) {
    const other = ['force', 'new-only', ...RETRY_FLAGS, 'summary-only', 'include-interrupted', 'quick', 'check-mx', 'revalidate', 'dry-run', 'ignore-robot-disallow', 'parallel-files'].filter((f) => flags.has(f));
    if (other.length) throw new Error(`--unique only combines existing outputs; it can't be used with --${other.join(', --')}`);
    await beginRun({ filter });
    await runUnique(store, fileArgs, filter);
    await store.runs.append({ type: 'run.end', run: runId, durationMs: Date.now() - startedAt, failedFiles: 0 });
    await shutdown();
    return 0;
  }
  const base = flags.has('quick') ? QUICK_OPTIONS : DEFAULT_OPTIONS;
  const opts: RunOptions = {
    maxPages: values.get('max-pages') ?? base.maxPages,
    browserPages: values.get('browser-pages') ?? base.browserPages,
    maxDepth: values.get('max-depth') ?? base.maxDepth,
    budgetMs: (values.get('budget') ?? base.budgetMs / 60_000) * 60_000,
    concurrency: Math.max(1, values.get('concurrency') ?? 12),
    pageConcurrency: Math.max(1, values.get('page-concurrency') ?? base.pageConcurrency),
    hostConcurrency: Math.max(1, values.get('host-concurrency') ?? 3),
    checkMx: flags.has('check-mx'),
    revalidateDays: flags.has('revalidate') ? values.get('revalidate') ?? 0 : DEFAULT_REVALIDATE_DAYS,
    filter,
    ...(ignoreRobotDisallow ? { ignoreRobotDisallow: true } : {}),
  };
  if (retry) retry.maxPages = opts.maxPages;
  setHostConcurrency(opts.hostConcurrency);
  await beginRun(opts);
  log.info({ argv: process.argv.slice(2), options: opts, node: process.version, logDir: path.relative(ROOT, LOG_DIR) }, `Run ${runId} started (pid ${process.pid})`);
  if (!summaryOnly) log.info(`Crawl options: ${describe(opts)}`);
  if (ignoreRobotDisallow && !summaryOnly) log.warn('robots.txt Disallow rules are ignored this run (--ignore-robot-disallow); a 5xx robots.txt and the Crawl-delay still apply');
  if (filter) log.info(`Filter: ${describeFilter(filter)} (applied to the outputs, from the stored results; scraping still collects every email)`);
  // Named files run alphabetically too (`compareInputs`), whatever order they were given in.
  const files = fileArgs.map((f) => path.resolve(f)).sort(compareInputs);
  if (!files.length && !fs.existsSync(IN_DIR)) throw new Error(`No input files given and ${path.relative(ROOT, IN_DIR)}/ does not exist`);
  const targets = (files.length ? files : findInputs(IN_DIR)).map((f) => {
    const layout = fileLayout(groupOf(f), path.basename(f, path.extname(f)));
    return { file: f, layout };
  });
  const byOut = new Map<string, string>();
  for (const { file, layout } of targets) {
    const prev = byOut.get(layout.outFile);
    if (prev) throw new Error(`${prev} and ${file} would both write ${path.relative(ROOT, layout.outFile)}; rename one`);
    byOut.set(layout.outFile, file);
  }
  // An uncategorized list gets a folder named after it; if that name is also a category, the two share the folder.
  const categories = new Set(targets.map((t) => categoryOf(t.file)).filter(Boolean));
  for (const { file, layout } of targets) {
    if (!categoryOf(file) && categories.has(layout.group)) {
      log.warn({ input: path.relative(ROOT, file) }, `${path.basename(file)} has no category but shares results/${layout.group}/ with the "${layout.group}" category`);
    }
  }

  // The browser fallback needs Chromium; install it up front instead of failing every site that needs it.
  if (!dryRun && !summaryOnly && opts.browserPages > 0) await ensureBrowser();
  let failedFiles = 0;
  const scrapeTargets: { file: string; layout: (typeof targets)[number]['layout'] }[] = [];
  // A list that isn't scraped this run still gets its filtered CSV, built from its cache.
  const skipOrFilter = async (f: string, layout: (typeof targets)[number]['layout'], why: string) => {
    if (!filter) { log.info({ input: path.relative(ROOT, f) }, why); return; }
    if (dryRun) { log.info({ input: path.relative(ROOT, f) }, `${why}; would write the filtered CSV ${path.relative(ROOT, filteredPath(layout, filter))} from its stored results`); return; }
    log.info({ input: path.relative(ROOT, f) }, `${why}; writing its filtered CSV from the cache`);
    try {
      await withLogContext({ file: layout.id }, () => filterFile(store, f, layout, opts));
    } catch (err) {
      failedFiles++;
      if (err instanceof LockedError) log.error({ input: path.relative(ROOT, f), err }, `Skipping the filter for ${path.relative(IN_DIR, f)}: ${err.message}`);
      else log.error({ input: path.relative(ROOT, f), err }, `${path.relative(ROOT, f)} filter failed and was skipped; stack trace in logs/error-<date>.log`);
    }
  };
  for (const { file: f, layout } of targets) {
    if (!fs.existsSync(f)) { log.error({ input: f }, `Not found: ${f}`); failedFiles++; continue; }
    const interrupted = !!(await store.runs.interrupted(layout.group, layout.base));
    const hasOutput = fs.existsSync(layout.outFile);
    const skip = skipReason({ force, newOnly, retry: !!retry, summaryOnly, hasOutput, interrupted });
    if (skip === 'finished') {
      await skipOrFilter(f, layout, `Skipping ${path.relative(IN_DIR, f)} (output exists; use --force)`);
      continue;
    }
    if (skip === 'no-output-to-retry') {
      await skipOrFilter(f, layout, `Skipping ${path.relative(IN_DIR, f)} (no output yet, so nothing to retry; scrape it first)`);
      continue;
    }
    if (dryRun) {
      log.info({ input: path.relative(ROOT, f) }, await previewFile(store, f, layout, retry, summaryOnly, newOnly, filter, includeInterrupted));
      continue;
    }
    scrapeTargets.push({ file: f, layout });
  }
  // --parallel-files: every list scrapes at once and their sites share one pool, so the slow tail of one list
  // fills the slots another list's sites could use. Everything else keeps its own per-list pool, one list at a time.
  const parallel = parallelFiles && scrapeTargets.length > 1;
  const shared = parallel ? pLimit(opts.concurrency) : undefined;
  if (parallel) log.info({ files: scrapeTargets.length, concurrency: opts.concurrency }, `Scraping ${scrapeTargets.length} lists in parallel (--parallel-files); their sites share one ${opts.concurrency}-site pool`);
  // The lists set up at once but queue their sites into the shared pool in input (alphabetical) order.
  const turns = shared ? queueTurns(scrapeTargets.length) : undefined;
  const scrapeOne = async ({ file: f, layout }: (typeof scrapeTargets)[number], i: number) => {
    const turn = turns?.[i];
    try {
      await withLogContext({ file: layout.id }, () => processFile(store, f, layout, opts, retry, summaryOnly, newOnly, includeInterrupted, shared, parallel, turn));
    } catch (err) {
      // Ctrl+C closes the database under a list still finishing; that is the shutdown, not a broken file.
      if (isStopping()) { log.debug({ input: path.relative(ROOT, f), err }, `${path.relative(IN_DIR, f)} stopped during shutdown`); return; }
      // One unreadable or broken file never stops the others.
      failedFiles++;
      if (err instanceof LockedError) log.error({ input: path.relative(ROOT, f), err }, `Skipping ${path.relative(IN_DIR, f)}: ${err.message}`);
      else log.error({ input: path.relative(ROOT, f), err }, `${path.relative(ROOT, f)} failed and was skipped; stack trace in logs/error-<date>.log`);
    } finally {
      turn?.open(); // a list that failed or returned before queueing its sites never holds up the lists after it
    }
  };
  if (shared) await Promise.all(scrapeTargets.map(scrapeOne));
  else for (const [i, t] of scrapeTargets.entries()) { if (isStopping()) break; await scrapeOne(t, i); }
  // After Ctrl+C the signal handler finishes the shutdown and exits; no run.end, so the history shows it stopped.
  // A network outage has no signal handler, so the run shuts itself down here (same: no run.end, lists stay interrupted).
  if (isStopping()) {
    if (stopReason() !== 'network') return STOPPED;
    await shutdown();
    const n = discardedCount();
    log.error(`Network is down: no server has answered since ${new Date(lastAnswerAt()).toTimeString().slice(0, 8)} and the connectivity check failed (${outageReason()}). Stopped; ${n} site(s) in progress were not stored. Re-run the same command when the connection is back: it resumes the interrupted list(s), reusing every page already fetched.`);
    return NETWORK_DOWN;
  }
  if (dryRun) {
    for (const line of await staleState(store, findInputs(IN_DIR))) log.info(line);
    log.info('Dry run: nothing was scraped or written');
    await shutdown();
    return 0;
  }
  await store.runs.append({ type: 'run.end', run: runId, durationMs: Date.now() - startedAt, failedFiles });
  await shutdown();
  log.info({ durationMs: Date.now() - startedAt, failedFiles }, `Run ${runId} finished in ${fmtDuration(Date.now() - startedAt)}${failedFiles ? `; ${failedFiles} file(s) failed` : ''}`);
  return failedFiles ? 1 : 0;
}

/** main()'s answer once Ctrl+C has stopped the run: the signal handler owns the exit (after flushing the database). */
const STOPPED = -1;
/** Exit code when the run stopped because the internet went away (EX_TEMPFAIL: try again later). */
const NETWORK_DOWN = 75;

const shutdown = async () => {
  await db?.close();
  await closeBrowser();
};
installProcessHandlers(shutdown);
main().then(
  (code) => { if (code !== STOPPED && (!isStopping() || code === NETWORK_DOWN)) process.exit(code ?? 0); },
  async (err) => {
    if (isStopping()) return; // the signal handler is already shutting down and exits
    log.fatal({ err }, 'run failed');
    await shutdown().catch(() => undefined); // writes the buffered pages and frees the list locks
    process.exit(1);
  },
);
