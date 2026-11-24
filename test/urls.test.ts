import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonical, crawlable, normalizeInput, pageKey, priority, sectionPrefix, sitemapDepth, yieldPattern } from '../src/urls.js';

test('priority() survives malformed percent-encoding (H1)', () => {
  assert.equal(typeof priority(new URL('https://x.co.nz/100%-satisfaction'), 1), 'number');
  assert.equal(typeof priority(new URL('https://x.co.nz/a/%E0%A4%A'), 1), 'number');
});

test('priority() crawls level by level, likely-email pages first inside a level', () => {
  const pri = (path: string, depth: number) => priority(new URL('https://x.nz' + path), depth);
  assert.ok(pri('/random', 1) < pri('/other', 2), 'plain depth 1 before plain depth 2');
  assert.ok(pri('/services', 1) < pri('/random', 1), 'a likely page before a plain one in the same level');
  assert.ok(pri('/services', 2) > pri('/random', 1), 'but not before the level above');
  assert.ok(pri('/random', 999) < pri('/random', 1000), 'levels never overlap, however deep');
});

test('priority(): contact pages take a fast lane at any depth, listing details wait until the end', () => {
  const pri = (path: string, depth: number) => priority(new URL('https://x.nz' + path), depth);
  assert.ok(pri('/locations/auckland/contact', 3) < pri('/random', 1), 'contact page at depth 3 before a plain depth-1 page');
  assert.ok(pri('/contact', 1) < pri('/a/team', 2), 'the fast lane goes by depth too');
  assert.ok(pri('/random', 5) < pri('/used-cars/toyota-corolla-123', 1), 'a listing detail after every other page');
  assert.ok(pri('/blog/about-our-team', 1) > pri('/random', 9), 'a listing detail stays last even with a contact word');
});

test('priority(): in a section crawl, the section comes before the rest of the site', () => {
  const sec = '/branches/auckland';
  const pri = (path: string, depth: number) => priority(new URL('https://x.nz' + path), depth, sec);
  assert.ok(pri('/branches/auckland/a/b', 3) < pri('/news', 1), 'in-section depth 3 before outside depth 1');
  assert.ok(pri('/contact', 1) > pri('/branches/auckland/staff', 2), 'an outside contact page is not in the fast lane');
  assert.ok(pri('/contact', 1) < pri('/careers', 1), 'but still first among the outside pages of its level');
});

test('priority(): what the crawl learnt about a path moves its pages', () => {
  const u = new URL('https://x.nz/gallery/9');
  assert.ok(priority(u, 2, null, { cold: true }) > priority(new URL('https://x.nz/random'), 9), 'a cold path goes after every normal page');
  assert.ok(priority(new URL('https://x.nz/team/9'), 2, null, { cold: true }) < priority(new URL('https://x.nz/random'), 1), 'a contact page is never cold');
  assert.ok(priority(u, 2, null, { hotParent: true }) < priority(u, 2), 'found on a page that gave new emails');
  assert.ok(priority(u, 2, null, { warm: true }) < priority(u, 2), 'its path gave emails before');
  assert.ok(priority(u, 2, null, { hotParent: true, warm: true }) > priority(new URL('https://x.nz/b'), 1), 'still within its level');
});

test('yieldPattern() and sitemapDepth()', () => {
  assert.equal(yieldPattern(new URL('https://x.nz/Team/john')), '/team');
  assert.equal(yieldPattern(new URL('https://x.nz/about')), null);
  assert.equal(sitemapDepth(new URL('https://x.nz/p/q/r')), 3);
  assert.equal(sitemapDepth(new URL('https://x.nz/')), 1);
  assert.equal(sitemapDepth(new URL('https://x.nz/branches/auckland/staff'), '/branches/auckland'), 1);
  assert.equal(sitemapDepth(new URL('https://x.nz/news/a'), '/branches/auckland'), 2);
});

test('normalizeInput()', () => {
  assert.equal(normalizeInput('example.co.nz'), 'https://example.co.nz/');
  assert.equal(normalizeInput('"http://x.nz/a"'), 'http://x.nz/a');
  assert.equal(normalizeInput('Acme Ltd'), null);
  assert.equal(normalizeInput('ftp://x.nz'), null);
});

test('normalizeInput() repairs "www./" and rejects hosts without a real domain', () => {
  assert.equal(normalizeInput('www./broadbeachaustralia.com'), 'https://www.broadbeachaustralia.com/');
  assert.equal(normalizeInput('https://www./broadbeachaustralia.com'), 'https://www.broadbeachaustralia.com/');
  assert.equal(normalizeInput('https://www./'), null);
  assert.equal(normalizeInput('a..b.com'), null);
  assert.equal(normalizeInput('foo.notatld'), null);
  assert.equal(normalizeInput('http://127.0.0.1:8080/a'), 'http://127.0.0.1:8080/a');
});

test('canonical() drops tracking params, hash, www and trailing slash', () => {
  assert.equal(canonical(new URL('https://www.x.nz/a/?utm_source=f&b=1#top')), 'https://x.nz/a?b=1');
});

test('canonical() keeps the scheme, so URLs saved in earlier caches still match', () => {
  assert.equal(canonical(new URL('http://www.x.nz/a/?b=1')), 'http://x.nz/a?b=1');
  assert.equal(canonical(new URL('https://x.nz/')), 'https://x.nz/');
});

test('pageKey() gives one page one key, however its URL is spelled', () => {
  const same = [
    'https://www.x.nz/contact',
    'http://x.nz/contact/',
    'https://x.nz/contact?utm_source=a&utm_medium=b',
    'https://x.nz/contact?fbclid=1&gclid=2#team',
    'https://x.nz/contact?q=',
    'https://x.nz//contact/index.html',
    'https://X.NZ/contact;jsessionid=ABC123',
    'https://x.nz/contact?PHPSESSID=9',
  ];
  for (const u of same) assert.equal(pageKey(new URL(u)), 'x.nz/contact', u);
  assert.equal(pageKey(new URL('https://x.nz/')), 'x.nz/');
  assert.equal(pageKey(new URL('https://x.nz/index.php')), 'x.nz/');
  assert.equal(pageKey(new URL('https://x.nz/list?b=2&a=1')), pageKey(new URL('http://www.x.nz/list/?a=1&b=2&utm_x=1')));
});

test('pageKey() keeps params that select a different page apart', () => {
  assert.notEqual(pageKey(new URL('https://x.nz/list?page=2')), pageKey(new URL('https://x.nz/list?page=3')));
  assert.notEqual(pageKey(new URL('https://x.nz/list?page=2')), pageKey(new URL('https://x.nz/list')));
  assert.notEqual(pageKey(new URL('https://x.nz/a')), pageKey(new URL('https://x.nz/b')));
  assert.notEqual(pageKey(new URL('https://x.nz/a')), pageKey(new URL('https://y.nz/a')));
});

test('crawlable() keeps same-site HTML pages only', () => {
  assert.ok(crawlable(new URL('https://www.x.nz/team'), 'x.nz'));
  assert.ok(!crawlable(new URL('https://other.nz/team'), 'x.nz'));
  assert.ok(!crawlable(new URL('https://x.nz/brochure.pdf'), 'x.nz'));
  assert.ok(!crawlable(new URL('https://x.nz/wp-login.php'), 'x.nz'));
});

test('sectionPrefix()', () => {
  assert.equal(sectionPrefix(new URL('https://x.nz/'), new URL('https://x.nz/home')), null);
  assert.equal(sectionPrefix(new URL('https://x.nz/'), new URL('https://x.nz/en')), null);
  assert.equal(sectionPrefix(new URL('https://x.nz/'), new URL('https://group.nz/dealers/x')), '/dealers/x');
  assert.equal(sectionPrefix(new URL('https://x.nz/branch'), new URL('https://x.nz/branch')), '/branch');
});
