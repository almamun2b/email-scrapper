import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { consoleMessage, retentionDays } from '../src/logger.js';

test('console lines name the site and URL that the hidden fields hold', () => {
  assert.equal(
    consoleMessage({ msg: 'headless browser failed on this site', site: 'https://www.aolimo.com.au/' }),
    '[aolimo.com.au] headless browser failed on this site',
  );
  assert.equal(
    consoleMessage({ msg: 'request failed', site: 'https://x.nz/', url: 'https://x.nz/contact' }),
    '[x.nz] request failed — https://x.nz/contact',
  );
});

test('nothing is repeated that the message already says', () => {
  assert.equal(consoleMessage({ msg: '[3/9] x.nz — 2 emails', site: 'https://x.nz/' }), '[3/9] x.nz — 2 emails');
  assert.equal(
    consoleMessage({ msg: 'x.nz is rate-limiting requests; skipped /contact', site: 'https://x.nz/', url: 'https://x.nz/contact' }),
    'x.nz is rate-limiting requests; skipped /contact',
  );
  assert.equal(consoleMessage({ msg: 'run started' }), 'run started');
});

test('only the first line of an error is appended, and assertion noise is left out', () => {
  assert.equal(consoleMessage({ msg: 'failed', err: { message: 'browserType.launch: boom\n╔═══ banner ═══╗' } }), 'failed: browserType.launch: boom');
  assert.equal(consoleMessage({ msg: 'closed mid-response', err: { type: 'AssertionError', message: 'false == true' } }), 'closed mid-response');
});

test('LOG_RETENTION_DAYS: empty falls back to 30, 0 keeps the logs forever', () => {
  assert.equal(retentionDays(undefined), 30);
  assert.equal(retentionDays(''), 30);
  assert.equal(retentionDays('0'), 0);
  assert.equal(retentionDays('7'), 7);
});

test('SIGHUP (terminal closed, SSH dropped) shuts down like Ctrl+C and exits 129', () => {
  const code = `import('./src/logger.ts').then(({ installProcessHandlers }) => { installProcessHandlers(async () => {}); process.kill(process.pid, 'SIGHUP'); setTimeout(() => {}, 10000); })`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', code], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 129, r.stderr + r.stdout);
  assert.match(r.stdout + r.stderr, /SIGHUP received, shutting down/);
});
