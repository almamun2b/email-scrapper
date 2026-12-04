import type { SiteResult } from '../crawler.js';
import { Prisma as P } from '../generated/prisma/client.js';
import { log } from '../logger.js';
import { emailColumns, num, siteColumns, toSiteResult } from './codec.js';
import type { Prisma } from './client.js';
import type { ListDirectory } from './lists.js';

/** Which scrape of which list a site result belongs to. */
export interface ListRef {
  cat: string;
  list: string;
  generation: number; // a fresh re-scrape of a list opens the next one
  run: string;
}

/** What a list's newest generation holds, in numbers (`SitesRepo.currentStats`). */
export interface ListStats {
  cat: string;
  list: string;
  generation: number;
  stored: number;
  withEmails: number;
  failed: number;
  emails: number; // as stored, before the CSV's per-email dedupe and current name/email rules
  budgetQueued: number; // sites --retry-budget-queued would continue
  capped: number; // sites --retry-capped would continue
  rateLimited: number; // sites --retry-rate-limited would fetch
  lastWritten: number;
}

/** One stored result with where it belongs. */
export interface StoredSite {
  cat: string;
  list: string;
  generation: number;
  site: string;
  writtenAt: number;
  result: SiteResult;
}

const EMAIL_CHUNK = 400; // rows of 7 values per statement: far below SQLite's bound-variable limit
const SCAN_PAGE = 400;
const LOAD_PAGE = 400; // Prisma binds one parameter per site for the emails query, and assumes SQLite allows 999

/**
 * The result of every site of every list (`site_results` + `site_emails`). Within the newest generation of a list
 * the last result of a site wins; a `drop` removes it (a retry that crawls a failed site afresh drops the old row so
 * an interrupted retry still redoes it). Earlier generations stay and are ignored unless asked for, the way a
 * re-scrape used to rotate the old cache aside.
 */
export class SitesRepo {
  constructor(private readonly prisma: Prisma, private readonly lists: ListDirectory, private readonly readOnly = false) {}

  private guard(): void {
    if (this.readOnly) throw new Error('the database is open read-only');
  }

  /** The newest generation of a list; 0 if it has no rows. */
  async generation(cat: string, list: string): Promise<number> {
    const listId = await this.lists.find(cat, list);
    if (listId === undefined) return 0;
    const r = await this.prisma.siteResult.aggregate({ where: { listId }, _max: { generation: true } });
    return r._max.generation ?? 0;
  }

  /** The list's results by site, from `generation` (default: the newest). A generation with no rows yet is empty. */
  async loadList(cat: string, list: string, generation?: number): Promise<Map<string, SiteResult>> {
    const out = new Map<string, SiteResult>();
    const listId = await this.lists.find(cat, list);
    if (listId === undefined) return out;
    const gen = generation ?? (await this.generation(cat, list));
    if (!gen) return out;
    // A page of rows at a time: the emails of a whole big list in one query would exceed SQLite's bound-parameter limit.
    let cursor: number | undefined;
    for (;;) {
      const rows = await this.prisma.siteResult.findMany({
        where: { listId, generation: gen }, orderBy: { id: 'asc' }, take: LOAD_PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: { emails: { orderBy: { position: 'asc' } } },
      });
      for (const row of rows) {
        try {
          out.set(row.site, toSiteResult(row));
        } catch (err) {
          log.warn({ err, site: row.site, cat, list }, `unreadable result for ${row.site} in ${cat}/${list}; it will be scraped again`);
        }
      }
      if (rows.length < LOAD_PAGE) return out;
      cursor = rows[rows.length - 1].id;
    }
  }

  /** Appends (stores) a finished site's result in the list's generation, replacing an earlier row of the same site. */
  async append(who: ListRef, r: SiteResult, at = Date.now()): Promise<void> {
    this.guard();
    const listId = await this.lists.ensure(who.cat, who.list);
    const cols = siteColumns(r);
    const emails = emailColumns(r.emails);
    const { resume, extra, ...scalars } = cols;
    const data = { ...scalars, resume, extra: extra ? (extra as P.InputJsonObject) : P.DbNull, run: who.run, writtenAt: new Date(at) };
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.siteResult.upsert({
        where: { listId_generation_site: { listId, generation: who.generation, site: r.site } },
        create: { listId, generation: who.generation, site: r.site, ...data },
        update: data,
        select: { id: true },
      });
      await tx.siteEmail.deleteMany({ where: { siteResultId: row.id } });
      for (let i = 0; i < emails.length; i += EMAIL_CHUNK) {
        await tx.siteEmail.createMany({ data: emails.slice(i, i + EMAIL_CHUNK).map((e) => ({ siteResultId: row.id, ...e })) });
      }
    });
  }

  /** Removes a site's row from the list's generation, so the site is scraped again. */
  async drop(who: ListRef, site: string): Promise<void> {
    this.guard();
    const listId = await this.lists.find(who.cat, who.list);
    if (listId === undefined) return;
    await this.prisma.siteResult.deleteMany({ where: { listId, generation: who.generation, site } });
  }

  /** The lists that have rows: newest generation and how many sites it holds. */
  async listSummaries(): Promise<{ cat: string; list: string; generation: number; sites: number }[]> {
    const rows = await this.prisma.$queryRaw<{ cat: string; list: string; generation: bigint | number; sites: bigint | number }[]>`
      SELECT c.name AS cat, l.name AS list, s.generation AS generation, COUNT(*) AS sites
      FROM site_results s JOIN lists l ON l.id = s.list_id JOIN categories c ON c.id = l.category_id
      WHERE s.generation = (SELECT MAX(generation) FROM site_results WHERE list_id = s.list_id)
      GROUP BY s.list_id, s.generation ORDER BY c.name, l.name`;
    return rows.map((r) => ({ cat: r.cat, list: r.list, generation: num(r.generation), sites: num(r.sites) }));
  }

  /** Per list, what its newest generation holds: sites stored, with emails, failed (no emails + an error), emails as stored, and the sites a retry flag could continue. For `npm run status`. */
  async currentStats(): Promise<ListStats[]> {
    const rows = await this.prisma.$queryRaw<{ cat: string; list: string; generation: bigint | number; stored: bigint | number; with_emails: bigint | number; failed: bigint | number; emails: bigint | number; budget: bigint | number; capped: bigint | number; limited: bigint | number; last: bigint | number }[]>`
      SELECT c.name AS cat, l.name AS list, s.generation AS generation, COUNT(*) AS stored,
        SUM(s.email_count > 0) AS with_emails, SUM(s.email_count = 0 AND s.error IS NOT NULL) AS failed, SUM(s.email_count) AS emails,
        SUM(COALESCE(s.budget_queued, 0) > 0) AS budget, SUM(COALESCE(s.cap_queued, 0) > 0) AS capped, SUM(COALESCE(s.rate_limited, 0) > 0) AS limited,
        MAX(s.written_at) AS last
      FROM site_results s JOIN lists l ON l.id = s.list_id JOIN categories c ON c.id = l.category_id
      WHERE s.generation = (SELECT MAX(generation) FROM site_results WHERE list_id = s.list_id)
      GROUP BY s.list_id, s.generation ORDER BY c.name, l.name`;
    return rows.map((r) => ({
      cat: r.cat, list: r.list, generation: num(r.generation), stored: num(r.stored), withEmails: num(r.with_emails), failed: num(r.failed), emails: num(r.emails),
      budgetQueued: num(r.budget), capped: num(r.capped), rateLimited: num(r.limited), lastWritten: num(r.last),
    }));
  }

  /** The sites stored in a list's newest generation (just the site column: no emails, no saved crawl state). */
  async storedSites(cat: string, list: string): Promise<Set<string>> {
    const listId = await this.lists.find(cat, list);
    if (listId === undefined) return new Set();
    const gen = await this.generation(cat, list);
    if (!gen) return new Set();
    const rows = await this.prisma.siteResult.findMany({ where: { listId, generation: gen }, select: { site: true } });
    return new Set(rows.map((r) => r.site));
  }

  /** How many results were stored since `sinceMs` (epoch ms), in any list: the scrape's current speed. */
  recentCount(sinceMs: number): Promise<number> {
    return this.prisma.siteResult.count({ where: { writtenAt: { gte: new Date(sinceMs) } } });
  }

  /** The business name and landing URL of every site ever scraped, oldest first: names another company's email by what we know of it. */
  async businessNames(): Promise<{ site: string; finalUrl: string; business: string }[]> {
    return this.prisma.siteResult.findMany({ where: { business: { not: '' } }, select: { site: true, finalUrl: true, business: true }, orderBy: [{ writtenAt: 'asc' }, { id: 'asc' }] });
  }

  /**
   * Calls `cb` for every stored result (all lists and generations), in the order they were stored, reading a page of
   * rows at a time. For reports and word-list builders, not for runs. The saved crawl state is skipped unless asked for.
   */
  async scan(cb: (row: StoredSite) => void, opts: { resume?: boolean } = {}): Promise<void> {
    let cursor: number | undefined;
    for (;;) {
      const rows = await this.prisma.siteResult.findMany({
        take: SCAN_PAGE, orderBy: { id: 'asc' }, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: { emails: { orderBy: { position: 'asc' } }, list: { include: { category: true } } },
      });
      if (!rows.length) return;
      for (const row of rows) {
        cb({ cat: row.list.category.name, list: row.list.name, generation: row.generation, site: row.site, writtenAt: row.writtenAt.getTime(), result: toSiteResult(opts.resume ? row : { ...row, resume: null }) });
      }
      cursor = rows[rows.length - 1].id;
    }
  }
}
