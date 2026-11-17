import zlib from 'node:zlib';
import type { FoundOnPage, ResumeState, SiteResult } from '../crawler.js';

/**
 * Compact storage for the two bulky parts of a row: a page's link list and a site's saved crawl state. Both are
 * JSON compressed with zstd (they are only ever read back whole, and links are most of a page record's bytes).
 */
const LEVEL = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } };

export function zip(value: unknown): Buffer<ArrayBuffer> {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(value)), LEVEL) as Buffer<ArrayBuffer>;
}

export function unzip<T>(blob: Uint8Array): T {
  return JSON.parse(zlib.zstdDecompressSync(blob).toString('utf8')) as T;
}

/** The list of a page's links as stored: nothing at all for a page with none. */
export const packLinks = (links: string[] | undefined): Buffer<ArrayBuffer> | null => (links?.length ? zip(links) : null);
export const unpackLinks = (blob: Uint8Array | null | undefined): string[] => (blob && blob.length ? unzip<string[]>(blob) : []);

/** A raw-query number column: the driver returns BigInt for integers and Date for DATETIME columns. */
export const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : v instanceof Date ? v.getTime() : (v as number));
/** A raw-query JSON column: text, or already parsed. */
export const json = <T>(v: unknown): T | undefined => (v === null || v === undefined ? undefined : typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

// ---- SiteResult <-> rows --------------------------------------------------------------------------------------

/** The columns of a site_results row that come from the SiteResult (everything but its identity). */
export interface SiteColumns {
  schemaVersion: number | null;
  finalUrl: string;
  business: string;
  pages: number;
  reused: number | null;
  usedBrowser: boolean;
  rateLimited: number | null;
  budgetQueued: number | null;
  capQueued: number | null;
  error: string | null;
  errorDetail: string | null;
  emailCount: number;
  resume: Buffer<ArrayBuffer> | null;
  extra: Record<string, unknown> | null;
}

export interface EmailColumns {
  position: number;
  email: string;
  name: string | null;
  link: string;
  pageTitle: string | null;
  source: string | null;
  nameFrom: string | null;
}

const orNull = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

export function siteColumns(r: SiteResult): SiteColumns {
  const { v, site: _site, finalUrl, business, emails, pages, reused, usedBrowser, rateLimited, budgetQueued, capQueued, resume, error, errorDetail, ...extra } = r;
  return {
    schemaVersion: orNull(v),
    finalUrl: finalUrl ?? '',
    business: business ?? '',
    pages: pages ?? 0,
    reused: orNull(reused),
    usedBrowser: !!usedBrowser,
    rateLimited: orNull(rateLimited),
    budgetQueued: orNull(budgetQueued),
    capQueued: orNull(capQueued),
    error: orNull(error),
    errorDetail: orNull(errorDetail),
    emailCount: emails?.length ?? 0,
    resume: resume ? zip(resume) : null,
    extra: Object.keys(extra).length ? extra : null,
  };
}

export function emailColumns(emails: FoundOnPage[] | undefined): EmailColumns[] {
  return (emails ?? []).map((e, position) => ({
    position,
    email: e.email,
    name: e.name ?? null,
    link: e.link,
    pageTitle: orNull(e.pageTitle),
    source: orNull(e.source),
    nameFrom: orNull(e.nameFrom),
  }));
}

export interface SiteRowLike extends Omit<SiteColumns, 'resume' | 'extra' | 'emailCount'> {
  site: string;
  resume: Uint8Array | null;
  extra: unknown;
  emails: Omit<EmailColumns, 'position'>[];
}

/** The SiteResult a row was made from: absent optional fields stay absent. */
export function toSiteResult(row: SiteRowLike): SiteResult {
  const r: SiteResult = {
    site: row.site,
    finalUrl: row.finalUrl,
    business: row.business,
    emails: row.emails.map((e): FoundOnPage => ({
      email: e.email,
      name: e.name,
      ...(e.source !== null ? { source: e.source as FoundOnPage['source'] } : {}),
      ...(e.nameFrom !== null ? { nameFrom: e.nameFrom as FoundOnPage['nameFrom'] } : {}),
      link: e.link,
      ...(e.pageTitle !== null ? { pageTitle: e.pageTitle } : {}),
    })),
    pages: row.pages,
    usedBrowser: row.usedBrowser,
  };
  if (row.schemaVersion !== null) r.v = row.schemaVersion;
  if (row.reused !== null) r.reused = row.reused;
  if (row.rateLimited !== null) r.rateLimited = row.rateLimited;
  if (row.budgetQueued !== null) r.budgetQueued = row.budgetQueued;
  if (row.capQueued !== null) r.capQueued = row.capQueued;
  if (row.error !== null) r.error = row.error;
  if (row.errorDetail !== null) r.errorDetail = row.errorDetail;
  if (row.resume) r.resume = unzip<ResumeState>(row.resume);
  if (row.extra && typeof row.extra === 'object') Object.assign(r, row.extra);
  return r;
}
