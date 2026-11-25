import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blockDomains, buildList, isBlocked, isExcluded, isOfficial, isScraped, loadExclusions, nextListName, saveExclusions, targetListName, writeList } from '../scripts/new-list.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-newlist-'));

test('nextListName: base first, then -2, -3 without touching existing files', () => {
  const dir = tmp();
  assert.equal(nextListName(dir, 'pizza-shops', 'au'), 'pizza-shops.au.csv');
  fs.writeFileSync(path.join(dir, 'pizza-shops.au.csv'), 'name,website\n');
  assert.equal(nextListName(dir, 'pizza-shops', 'au'), 'pizza-shops-2.au.csv');
  fs.writeFileSync(path.join(dir, 'pizza-shops-2.au.csv'), 'name,website\n');
  assert.equal(nextListName(dir, 'pizza-shops', 'au'), 'pizza-shops-3.au.csv');
  assert.equal(nextListName(dir, 'pizza-chains', 'au'), 'pizza-chains.au.csv');
  assert.equal(nextListName(dir, 'pizza-shops', 'nz'), 'pizza-shops.nz.csv');
});

test('buildList: drops known sites, platforms, invalid and repeated candidates', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'pizza-shops.au.csv'), 'name,website\nOld,https://www.oldpizza.com.au\n');
  const cand = path.join(tmp(), 'c.csv');
  fs.writeFileSync(cand, [
    'name,website',
    'Old again,http://oldpizza.com.au/',
    'New,https://newpizza.com.au/#top',
    'New twice,https://www.newpizza.com.au',
    'Insta,https://instagram.com/somepizza',
    'Uber,https://www.ubereats.com/store/x',
    'Bad,not a url',
    'Other,https://luigis.co.nz/menu',
  ].join('\n'));
  const r = buildList(dir, 'pizza-shops', 'au', cand, { outDir: tmp() });
  assert.equal(path.basename(r.file), 'pizza-shops.au.csv', 'not scraped yet: the new sites join the existing list');
  assert.deepEqual(r.rows, [{ name: 'New', website: 'https://newpizza.com.au' }, { name: 'Other', website: 'https://luigis.co.nz/menu' }]);
  assert.deepEqual([r.known, r.blocked, r.invalid, r.repeated], [1, 2, 1, 1]);
  assert.equal(fs.readdirSync(dir).length, 1); // buildList writes nothing
});

test('isBlocked: matches the registrable domain, not lookalikes', () => {
  assert.equal(isBlocked('https://m.facebook.com/x'), true);
  assert.equal(isBlocked('https://www.menulog.com.au/'), true);
  assert.equal(isBlocked('https://facebookpizza.com.au/'), false);
  assert.equal(isBlocked('https://venues.posbosshq.com/NZ/my-store-4867'), true);
  assert.equal(isBlocked('https://pizzabros.co.nz/'), false);
  assert.equal(isBlocked('http://clunesps.vic.edu.au'), true);
  assert.equal(isBlocked('https://www.ozfoodhunter.com.au/euro-pizza'), true);
  assert.equal(isBlocked('https://forestopizza.square.site'), false);
});

test('isBlocked: booking platforms and short links from the data file, lookalike business names allowed', () => {
  assert.equal(isBlocked('https://abnb.me/x1y2'), true);
  assert.equal(isBlocked('https://www.stayz.com.au/holiday-rental/p123'), true);
  assert.equal(isBlocked('https://www.airbnb.co.nz/rooms/9'), true);
  assert.equal(isBlocked('http://www.marulanstayz.com/'), false);
  assert.equal(isBlocked('http://www.dalblairbnb.com.au'), false);
});

test('blockDomains: --block adds registrable domains from domains, hosts or URLs', () => {
  assert.equal(isBlocked('https://listings.someplatform.com.au/a'), false);
  blockDomains(['https://www.someplatform.com.au/x', ' OTHERPLATFORM.co.nz ', '']);
  assert.equal(isBlocked('https://listings.someplatform.com.au/a'), true);
  assert.equal(isBlocked('https://otherplatform.co.nz/'), true);
  assert.equal(isBlocked('https://someplatformpizza.com.au/'), false);
});

test('buildList: reports shared domains with their row and name counts', () => {
  const dir = tmp();
  const cand = path.join(tmp(), 'shared.csv');
  const rows = ['name,website'];
  for (let i = 0; i < 6; i++) rows.push(`Place ${i},https://listings.example-host.com.au/p${i}`);
  for (let i = 0; i < 5; i++) rows.push(`Acme Store,https://www.acme.com.au/stores/s${i}`);
  rows.push('Solo,https://solo.com.au');
  fs.writeFileSync(cand, rows.join('\n'));
  const r = buildList(dir, 'x', 'au', cand);
  assert.deepEqual(r.shared, [{ domain: 'example-host.com.au', rows: 6, names: 6 }, { domain: 'acme.com.au', rows: 5, names: 1 }]);
});

test('buildList: reports platform-looking hosts at any row count, not a business on its own app. domain', () => {
  const cand = path.join(tmp(), 'hosts.csv');
  fs.writeFileSync(cand, ['name,website', 'Cafe A,https://app.ordering-host.com/a', 'Cafe B,https://app.ordering-host.com/b',
    'Motel C,https://bookings.booking-host.com.au/c', 'Plain,https://plain.com.au', 'Own App,https://app.com.au',
    'Shop,https://www.myshop.com.au'].join('\n'));
  const r = buildList(tmp(), 'x', 'au', cand);
  assert.deepEqual(r.platformHosts, [
    { host: 'app.ordering-host.com', domain: 'ordering-host.com', rows: 2 },
    { host: 'bookings.booking-host.com.au', domain: 'booking-host.com.au', rows: 1 },
  ]);
  assert.equal(r.rows.length, 6); // report only: nothing is dropped
});

test('targetListName: new sites join the newest file until it is scraped, then the next number starts', () => {
  const dir = path.join(tmp(), 'pizza-au');
  const out = tmp();
  fs.mkdirSync(dir);
  const scrape = (f: string) => { fs.mkdirSync(path.join(out, 'emails', 'pizza-au'), { recursive: true }); fs.writeFileSync(path.join(out, 'emails', 'pizza-au', f), 'name,email,website,link\n'); };
  assert.equal(targetListName(dir, 'pizza-shops', 'au', out), 'pizza-shops.au.csv', 'no file yet: the base list');
  fs.writeFileSync(path.join(dir, 'pizza-shops.au.csv'), 'name,website\nA,https://a.com.au\n');
  assert.equal(targetListName(dir, 'pizza-shops', 'au', out), 'pizza-shops.au.csv', 'the unscraped base list is added to');
  assert.equal(isScraped(dir, 'pizza-shops.au.csv', out), false);
  scrape('pizza-shops.au.csv');
  assert.equal(isScraped(dir, 'pizza-shops.au.csv', out), true);
  assert.equal(targetListName(dir, 'pizza-shops', 'au', out), 'pizza-shops-2.au.csv', 'a scraped file is never added to');
  fs.writeFileSync(path.join(dir, 'pizza-shops-2.au.csv'), 'name,website\nB,https://b.com.au\n');
  assert.equal(targetListName(dir, 'pizza-shops', 'au', out), 'pizza-shops-2.au.csv');
  scrape('pizza-shops-2.au.csv');
  assert.equal(targetListName(dir, 'pizza-shops', 'au', out), 'pizza-shops-3.au.csv');
  assert.equal(targetListName(dir, 'pizza-chains', 'au', out), 'pizza-chains.au.csv', 'other lists are separate');
  const cand = path.join(tmp(), 'cand.csv');
  fs.writeFileSync(cand, 'name,website\nB,https://b.com.au\nC,https://c.com.au\n');
  const r = buildList(dir, 'pizza-shops', 'au', cand, { outDir: out });
  assert.equal(path.basename(r.file), 'pizza-shops-3.au.csv');
  assert.deepEqual(r.rows.map((x) => x.website), ['https://c.com.au'], 'sites already in the category are dropped');
});

test('writeList: appends in the file\'s own line ending, on a new line, so every row is read back', async () => {
  const { readSites } = await import('../src/input.js');
  const dir = tmp();
  const crlf = path.join(dir, 'a.au.csv');
  fs.writeFileSync(crlf, 'name,website\r\nA,https://a.com.au\r\nB,https://b.com.au'); // CRLF, no final newline
  assert.equal(writeList({ file: crlf, rows: [{ name: 'C', website: 'https://c.com.au' }, { name: 'D', website: 'https://d.com.au' }] }), 'added');
  const text = fs.readFileSync(crlf, 'utf8');
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, 'no LF-only line');
  assert.equal(text.split('\r\n').filter(Boolean).length, 5, 'header + 4 rows, none glued together');
  assert.equal(readSites(crlf).sites.length, 4);
  const fresh = path.join(dir, 'sub', 'b.au.csv');
  assert.equal(writeList({ file: fresh, rows: [{ name: 'E', website: 'https://e.com.au' }] }), 'written');
  assert.equal(fs.readFileSync(fresh, 'utf8'), 'name,website\nE,https://e.com.au\n');
});

test('isOfficial / isBlocked: government and education sites of any country, unless keepGov', () => {
  for (const u of ['https://www.brisbane.qld.gov.au/', 'https://doc.govt.nz/parks', 'https://www.gov.uk/x', 'https://www.canada.ca.gc.ca/', 'https://www.nps.gov/yell',
    'https://www.service-public.gouv.fr/', 'https://www.gob.mx/', 'https://www.city.go.jp/', 'https://www.ox.ac.uk/', 'http://clunesps.vic.edu.au', 'https://www.harvard.edu/', 'https://www.army.mil/']) {
    assert.equal(isOfficial(u), true, u);
    assert.equal(isBlocked(u), true, u);
    assert.equal(isBlocked(u, true), false, `${u} with keepGov`);
  }
  for (const u of ['https://www.government-house.com.au/', 'https://goapp.co.uk/', 'https://shop.ac/', 'https://www.dreamworld.com.au/', 'https://govhack.org/']) {
    assert.equal(isOfficial(u), false, u);
  }
});

test('.exclude: saved once, read back, matches a whole domain or one page, and keeps sites out of buildList', () => {
  const dir = tmp();
  assert.deepEqual(saveExclusions(dir, ['https://www.aquaria.com.au/shop', 'zooadvertising.com.au', ' ', 'shop.zooadvertising.com.au']), ['aquaria.com.au/shop', 'zooadvertising.com.au']);
  assert.deepEqual(saveExclusions(dir, ['zooadvertising.com.au']), [], 'nothing added twice');
  const text = fs.readFileSync(path.join(dir, '.exclude'), 'utf8');
  assert.match(text, /^# Sites removed from this category by hand/);
  const ex = loadExclusions(dir);
  assert.equal(isExcluded('https://zooadvertising.com.au/', ex), true);
  assert.equal(isExcluded('https://blog.zooadvertising.com.au/x', ex), true, 'any host under the domain');
  assert.equal(isExcluded('https://aquaria.com.au/shop/', ex), true, 'that page');
  assert.equal(isExcluded('https://aquaria.com.au/', ex), false, 'only that page of the domain');
  fs.writeFileSync(path.join(dir, 'zoos.au.csv'), 'name,website\nZoo,https://realzoo.com.au\n');
  const cand = path.join(tmp(), 'cand.csv');
  fs.writeFileSync(cand, 'name,website\nAd,https://www.zooadvertising.com.au\nShop,https://aquaria.com.au/shop\nNew,https://newzoo.com.au\nOther,https://other.com.au\nCouncil,https://www.brisbane.qld.gov.au/zoo\n');
  const r = buildList(dir, 'zoos', 'au', cand, { outDir: tmp(), exclude: ['other.com.au'] });
  assert.deepEqual(r.rows.map((x) => x.website), ['https://newzoo.com.au']);
  assert.equal(r.excluded, 3, 'two from the file, one from this run');
  assert.equal(r.blocked, 1, 'the council site');
  assert.equal(loadExclusions(dir).domains.has('other.com.au'), false, "a run's own exclusions are not saved by buildList");
  assert.equal(buildList(dir, 'zoos', 'au', cand, { outDir: tmp(), keepGov: true }).rows.length, 3, 'keepGov keeps the council site');
  assert.equal(readdirCsv(dir).length, 1, 'the .exclude file is not a list');
});

const readdirCsv = (dir: string) => fs.readdirSync(dir).filter((f) => f.endsWith('.csv'));

test('validateFiles: drops duplicates across files (earlier file wins), platforms and invalid rows', async () => {
  const { validateFiles } = await import('../scripts/validate-lists.js');
  const dir = tmp();
  const a = path.join(dir, 'a.au.csv');
  const b = path.join(dir, 'b.au.csv');
  fs.writeFileSync(a, 'name,website\nOne,https://www.one.com.au\nOne again,https://one.com.au/\nFb,https://facebook.com/x\n');
  fs.writeFileSync(b, 'name,website\nOne,https://one.com.au\nTwo,https://two.com.au\nBad,not a url\n');
  const [ra, rb] = validateFiles([a, b]);
  assert.deepEqual(ra.rows.map((r) => r.website), ['https://www.one.com.au']);
  assert.equal(ra.repeated, 1);
  assert.equal(ra.blocked, 1);
  assert.deepEqual(rb.rows.map((r) => r.website), ['https://two.com.au']);
  assert.equal(rb.known, 1);
  assert.equal(rb.invalid, 1);
  fs.writeFileSync(path.join(dir, '.exclude'), 'two.com.au\n');
  const [, rb2] = validateFiles([a, b]);
  assert.equal(rb2.excluded, 1, "the category's .exclude file is applied");
  assert.deepEqual(rb2.rows, []);
});

test('foreignTld: keeps generic and own-country domains, drops other countries', async () => {
  const { foreignTld } = await import('../scripts/new-list.js');
  for (const u of ['https://a.com.au', 'https://a.net.au', 'https://a.com', 'https://a.kiwi', 'https://a.melbourne', 'https://a.co', 'https://a.io', 'https://a.gd', 'https://x.square.site']) assert.equal(foreignTld(u, 'au'), false, u);
  for (const u of ['https://a.co.uk', 'https://a.co.nz', 'https://a.jp', 'https://a.de', 'https://a.co.za']) assert.equal(foreignTld(u, 'au'), true, u);
  assert.equal(foreignTld('https://a.com.au', 'nz'), true);
  assert.equal(foreignTld('https://a.co.nz', 'nz'), false);
});

test('validateFiles / buildList with the country option drop other-country domains', async () => {
  const { validateFiles } = await import('../scripts/validate-lists.js');
  const dir = tmp();
  const f = path.join(dir, 'x.nz.csv');
  fs.writeFileSync(f, 'name,website\nA,https://a.co.nz\nB,https://b.com.au\nC,https://c.com\n');
  const [r] = validateFiles([f], true);
  assert.deepEqual(r.rows.map((x) => x.website), ['https://a.co.nz', 'https://c.com']);
  assert.equal(r.foreign, 1);
  assert.equal(validateFiles([f])[0].foreign, 0);
  const cand = path.join(tmp(), 'c.csv');
  fs.writeFileSync(cand, 'name,website\nD,https://d.co.nz\nB,https://b.com.au\n');
  const b = buildList(dir, 'y', 'nz', cand, { onlyCountry: true });
  assert.equal(b.foreign, 1);
  assert.equal(b.rows.length, 1);
});
