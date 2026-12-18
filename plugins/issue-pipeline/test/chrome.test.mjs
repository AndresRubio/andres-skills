import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findChrome, screenshotArgs, takeScreenshot } from '../skills/ship/scripts/lib/chrome.mjs';
import { tempDir } from './helpers/git.mjs';

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('findChrome prefers the override, then macOS apps, then Linux binaries', () => {
  const exists = (p) => p === MAC_CHROME || p === '/opt/chrome';
  const which = (name) => (name === 'chromium' ? '/usr/bin/chromium' : null);
  assert.equal(findChrome({ env: { ISSUE_PIPELINE_CHROME: '/opt/chrome' }, platform: 'darwin', exists, which }), '/opt/chrome');
  assert.equal(findChrome({ env: {}, platform: 'darwin', exists, which }), MAC_CHROME);
  assert.equal(findChrome({ env: {}, platform: 'linux', exists, which }), '/usr/bin/chromium');
  assert.equal(findChrome({ env: {}, platform: 'linux', exists: () => false, which: () => null }), null);
});

test('screenshotArgs isolates the profile and sets the size', () => {
  const args = screenshotArgs('http://localhost:5173/', '/tmp/out.png', { width: 800, height: 600, userDataDir: '/tmp/prof' });
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--window-size=800,600'));
  assert.ok(args.includes('--user-data-dir=/tmp/prof'));
  assert.ok(args.includes('--screenshot=/tmp/out.png'));
  assert.equal(args.at(-1), 'http://localhost:5173/');
});

test('takeScreenshot writes a PNG when Chrome is available', { timeout: 90_000 }, async (t) => {
  if (!findChrome()) {
    t.skip('no Chrome or Chromium on this machine');
    return;
  }
  const server = http.createServer((req, res) => res.end('<h1>hello</h1>'));
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const out = path.join(tempDir(), 'shot.png');
    const r = await takeScreenshot(`http://127.0.0.1:${server.address().port}/`, out);
    const bytes = readFileSync(r.path);
    assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    server.close();
  }
});

test('takeScreenshot creates the output directory when it does not exist', { timeout: 90_000 }, async (t) => {
  if (!findChrome()) {
    t.skip('no Chrome or Chromium on this machine');
    return;
  }
  const server = http.createServer((req, res) => res.end('<h1>hello</h1>'));
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const out = path.join(tempDir(), 'nested', 'screenshots', 'shot.png');
    const r = await takeScreenshot(`http://127.0.0.1:${server.address().port}/`, out);
    const bytes = readFileSync(r.path);
    assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    server.close();
  }
});

function fakeChrome(dir, name, body) {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

test('takeScreenshot resolves once the written file is stable, and stops the Chrome process afterwards', async () => {
  const dir = tempDir();
  const fake = fakeChrome(dir, 'fake-write-and-hang.cjs', `
    const fs = require('node:fs');
    const shot = process.argv.find((a) => a.startsWith('--screenshot='));
    const target = shot.slice('--screenshot='.length);
    fs.writeFileSync(target, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(target + '.pid', String(process.pid));
    setInterval(() => {}, 1000);
  `);
  const out = path.join(dir, 'shot.png');
  const r = await takeScreenshot('http://x/', out, { env: { ISSUE_PIPELINE_CHROME: fake }, timeoutMs: 10_000 });
  const bytes = readFileSync(r.path);
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const pid = Number(readFileSync(`${out}.pid`, 'utf8'));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('takeScreenshot resolves when Chrome writes the file and then exits normally', async () => {
  const dir = tempDir();
  const fake = fakeChrome(dir, 'fake-write-and-exit.cjs', `
    const fs = require('node:fs');
    const shot = process.argv.find((a) => a.startsWith('--screenshot='));
    const target = shot.slice('--screenshot='.length);
    fs.writeFileSync(target, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    process.exit(0);
  `);
  const out = path.join(dir, 'shot.png');
  const r = await takeScreenshot('http://x/', out, { env: { ISSUE_PIPELINE_CHROME: fake }, timeoutMs: 10_000 });
  const bytes = readFileSync(r.path);
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('takeScreenshot rejects with a timeout when Chrome never writes or exits', async () => {
  const dir = tempDir();
  const fake = fakeChrome(dir, 'fake-hang-only.cjs', 'setInterval(() => {}, 1000);');
  const out = path.join(dir, 'shot.png');
  await assert.rejects(
    takeScreenshot('http://x/', out, { env: { ISSUE_PIPELINE_CHROME: fake }, timeoutMs: 1000 }),
    /timed out/,
  );
});

test('takeScreenshot rejects when Chrome exits without writing the file', async () => {
  const dir = tempDir();
  const fake = fakeChrome(dir, 'fake-exit3.cjs', 'process.exit(3);');
  const out = path.join(dir, 'shot.png');
  await assert.rejects(
    takeScreenshot('http://x/', out, { env: { ISSUE_PIPELINE_CHROME: fake }, timeoutMs: 10_000 }),
    /exited \(code 3\)/,
  );
});

test('takeScreenshot waits out a helper that still writes to the profile, and leaves no profile behind', async () => {
  const dir = tempDir();
  // The helper runs in its own process group, so killing Chrome's group misses it, as a dying helper can.
  const fake = fakeChrome(dir, 'fake-late-writer.cjs', `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const value = (flag) => process.argv.find((a) => a.startsWith(flag)).slice(flag.length);
    const profile = value('--user-data-dir=');
    const late = \`const fs = require('node:fs'); const dir = process.argv[1] + '/Default'; const end = Date.now() + 900;
      for (let n = 0; Date.now() < end; n++) { try { fs.writeFileSync(dir + '/' + n, 'x'); } catch {} }\`;
    fs.mkdirSync(profile + '/Default');
    spawn(process.execPath, ['-e', late, profile], { detached: true, stdio: 'ignore' }).unref();
    fs.writeFileSync(\`${dir}/profile.txt\`, profile);
    fs.writeFileSync(value('--screenshot='), 'png');
    setInterval(() => {}, 1000);
  `);
  const out = path.join(dir, 'shot.png');
  const r = await takeScreenshot('http://localhost/', out, { env: { ISSUE_PIPELINE_CHROME: fake } });
  assert.equal(r.path, out);
  assert.equal(existsSync(readFileSync(path.join(dir, 'profile.txt'), 'utf8')), false);
});
