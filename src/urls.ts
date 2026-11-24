import { isIP } from 'node:net';
import { parse as parseDomain } from 'tldts';

const SKIP_EXT =
  /\.(pdf|docx?|xlsx?|pptx?|zip|rar|gz|7z|jpe?g|png|gif|svg|webp|avif|ico|bmp|tiff?|mp3|mp4|m4a|wav|avi|mov|wmv|webm|css|js|json|xml|rss|woff2?|ttf|eot|otf|exe|dmg|apk|csv|txt|ics)$/i;

const SKIP_PATH =
  /(\/wp-content\/uploads\/|\/wp-json\/|\/wp-admin|\/wp-login|\/xmlrpc|\/cart\b|\/checkout|\/login|\/logout|\/signin|\/register|\/my-account|\/feed\/?$|\/tag\/|\/author\/|\/calendar|\/cdn-cgi\/)/i;

const PRIORITY_PATH =
  /(contact|about|team|staff|people|our-|meet|doctor|dentist|vet\b|vets|veterinar|nurse|clinician|practitioner|location|clinic|practice|find-us|directory|enquir|reach|get-in-touch|connect|branch|hospital|service|sales|parts|finance|fleet|accessor|dealership|management|careers|groups|trade|agent|media|partner|booking|wholesale)/i;

// A path segment that starts a listing (car stock, offers, news). Pages *below* it are detail pages:
// dealer sites have thousands of them and they almost never carry emails.
const LISTING_SEGMENT =
  /^((new|used|demo|demonstrator|pre-owned|preowned)([-_]?(cars?|vehicles?|stock|inventory))?|stock|inventory|vehicles?|cars?|cars-for-sale|for-sale|search|listings?|showroom|offers?|specials?|news|blog|articles?|events?|products?)$/i;

/**
 * An input cell as a crawlable URL, or null. Repairs the "www./example.com" typo; rejects hosts with an
 * empty label ("www.") or without a registrable domain under a real public suffix (IP addresses pass).
 */
export function normalizeInput(raw: string): string | null {
  let s = raw.trim().replace(/^["']|["']$/g, '');
  if (!s) return null;
  s = s.replace(/^((?:https?:\/\/)?www)\.\/+/i, '$1.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname;
    if (!isIP(host.replace(/^\[|\]$/g, ''))) {
      if (!host.includes('.') || host.split('.').some((l) => !l)) return null;
      const d = parseDomain(host, { allowPrivateDomains: false });
      if (!d.domain || d.isIcann !== true) return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

export function baseHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

export function sameSite(url: URL, host: string): boolean {
  return baseHost(url.hostname) === baseHost(host);
}

// Params that never change which page is shown: campaign tracking and session ids.
const NOISE_PARAM = /^(utm_|fbclid$|gclid$|gclsrc$|dclid$|msclkid$|yclid$|igshid$|mc_|_ga$|_gl$|_hs|hsa_|mkt_tok$|ref$|source$|phpsessid$|jsessionid$|sessionid$)/i;
const INDEX_FILE = /\/(index|default)\.(html?|php|aspx?|jsp|cfm)$/i;

/** Canonical form used for de-duplication of pages. */
export function canonical(url: URL): string {
  const u = new URL(url.toString());
  u.hash = '';
  u.hostname = baseHost(u.hostname);
  let p = u.pathname.replace(/\/{2,}/g, '/').replace(/;jsessionid=[^/]*/i, '').replace(INDEX_FILE, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  u.pathname = p;
  // drop tracking params and empty ones (`?q=` shows the same page as no param), keep the rest (some sites use ?page=…)
  for (const [k, v] of [...u.searchParams]) {
    if (NOISE_PARAM.test(k) || v === '') u.searchParams.delete(k, v);
  }
  u.searchParams.sort();
  return u.toString();
}

/**
 * Identity of a page across a whole category: canonical() without the scheme, so http:// and https:// of one
 * page are the same page. Two URLs differing only in tracking, session or empty params, param order, `www.`, a
 * trailing slash, an index file or the #fragment get the same key. Params that select content (?page=2, ?id=7) don't.
 */
export function pageKey(url: URL): string {
  return canonical(url).replace(/^https?:\/\//i, '');
}

/** Whether a link is worth fetching as an HTML page. */
export function crawlable(url: URL, host: string): boolean {
  if (!/^https?:$/.test(url.protocol)) return false;
  if (!sameSite(url, host)) return false;
  if (SKIP_EXT.test(url.pathname)) return false;
  if (SKIP_PATH.test(url.pathname)) return false;
  // avoid crawl traps: many query params / very long URLs / deep paths
  if ([...url.searchParams.keys()].length > 2) return false;
  if (url.toString().length > 250) return false;
  if (url.pathname.split('/').length > 8) return false;
  return true;
}

/** True if `url` is inside the section rooted at `prefix` (e.g. /hospitals/auckland/central). */
export function inSection(url: URL, prefix: string): boolean {
  const p = url.pathname.replace(/\/+$/, '');
  return p === prefix || p.startsWith(prefix + '/');
}

/**
 * The path prefix to focus a crawl on, or null for a whole-site crawl.
 * A section is a landing page with a real path: one given in the input, one reached by a
 * redirect to another domain, or any path at least two segments deep. A single-segment
 * same-domain redirect like /home or /en is treated as the whole site.
 */
export function sectionPrefix(input: URL, landing: URL): string | null {
  const path = landing.pathname.replace(/\/+$/, '');
  if (!path || /^\/(index|default|home)(\.[a-z]+)?$/i.test(path)) return null;
  const inputHasPath = input.pathname.replace(/\/+$/, '') !== '';
  const crossDomain = baseHost(input.hostname) !== baseHost(landing.hostname);
  const deep = path.split('/').filter(Boolean).length >= 2;
  return inputHasPath || crossDomain || deep ? path : null;
}

const CONTACT_PATH = /(contact|get-in-touch|enquir|find-us|about|team|staff|meet|people)/i;

/** The home page, or a contact / about / team page: where a site lists its own addresses. */
export function isContactPage(url: URL): boolean {
  const p = url.pathname.replace(/\/+$/, '');
  return p === '' || /^\/(index|default|home)(\.[a-z]+)?$/i.test(p) || CONTACT_PATH.test(p);
}

/** What the crawl has learnt about a link's neighbourhood (see SiteCrawl in crawler.ts). */
export interface PriorityHints {
  hotParent?: boolean; // found on a page that gave new emails
  warm?: boolean; // its parent path already gave new emails
  cold?: boolean; // its parent path gave none in several pages
}

/** The parent path a page's yield is counted under (`/team` for `/team/john`), or null for a top-level page. */
export function yieldPattern(url: URL): string | null {
  const segs = url.pathname.split('/').filter(Boolean);
  return segs.length > 1 ? '/' + segs.slice(0, -1).join('/').toLowerCase() : null;
}

/**
 * The depth a sitemap URL is queued at: its path depth below the section (or the site root), at least 1. A sitemap
 * lists pages from every level, so putting them all at depth 1 would undo the level-by-level order.
 */
export function sitemapDepth(url: URL, section?: string | null): number {
  const segs = url.pathname.split('/').filter(Boolean).length;
  const base = section && inSection(url, section) ? section.split('/').filter(Boolean).length : 0;
  return Math.max(1, segs - base);
}

const TIER = 10_000_000;
const LEVEL = 1_000;

/**
 * Lower = fetched sooner. Pages go in tiers, each crawled level by level (depth 1, then 2, …), and inside a level
 * the likely-email pages first:
 *   0  contact / about / team / staff pages of the site (or section): the fast lane, at any depth
 *   1  every other page of the site (or section)
 *   2  pages outside the section (section crawls only)
 *   3  listing details (/used-cars/<car>, /blog/<post>) and pages under a path that keeps giving no emails
 */
export function priority(url: URL, depth: number, section?: string | null, hints: PriorityHints = {}): number {
  let p = url.pathname;
  try {
    p = decodeURIComponent(p);
  } catch { /* URL keeps invalid escapes like "/100%-off" as-is */ }
  const strong = CONTACT_PATH.test(p);
  const hit = PRIORITY_PATH.test(p);
  const segs = p.split('/').filter(Boolean);
  const listing = segs.slice(0, -1).some((s) => LISTING_SEGMENT.test(s));
  const outside = !!section && !inSection(url, section);
  const tier = listing || (hints.cold && !strong) ? 3 : outside ? 2 : strong ? 0 : 1;
  const within = (strong ? 0 : hit ? 5 : 20) + (url.search ? 4 : 0) - (hints.hotParent ? 10 : 0) - (hints.warm ? 5 : 0);
  return tier * TIER + Math.max(depth, 0) * LEVEL + within;
}
