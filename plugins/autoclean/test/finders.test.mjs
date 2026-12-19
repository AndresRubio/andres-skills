import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseVulture, parseKnip, scriptTargets, runFinders, FinderError, finderLimits } from '../skills/autoclean/scripts/lib/finders.mjs';
import { loadConfig } from '../skills/autoclean/scripts/lib/config.mjs';
import { fakeBins, calls } from './helpers/fake-bin.mjs';
import { hungScript, untilStarted, goneSoon } from './helpers/hung.mjs';

const dataDir = path.join(import.meta.dirname, 'data');
const vultureText = fs.readFileSync(path.join(dataDir, 'vulture.txt'), 'utf8');
const vultureLines = vultureText.split('\n').filter(Boolean);
const knipReport = JSON.parse(fs.readFileSync(path.join(dataDir, 'knip.json'), 'utf8'));

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finders-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return dir;
}

async function withPath(binDir, fn) {
  const saved = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${saved}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = saved;
  }
}

test('parseVulture returns one candidate per line', () => {
  const found = parseVulture(vultureText);
  assert.equal(found.length, vultureLines.length);
  found.forEach((c, i) => {
    assert.equal(c.finder, 'vulture');
    assert.equal(c.evidence, vultureLines[i]);
  });
  assert.deepEqual(new Set(found.map((c) => c.kind)), new Set(['function', 'method', 'variable', 'import']));
  const imp = found.find((c) => c.kind === 'import');
  assert.equal(imp.name, 'Tracer');
  assert.equal(imp.line, 20);
  assert.equal(imp.confidence, 90);
  assert.equal(imp.file, 'src/boe_agent/comandos/trazas.py');
  const tests = found.filter((c) => c.confidence === 100);
  assert.equal(tests.length, 2);
  assert.ok(tests.every((c) => c.file.startsWith('tests/')));
});

test('parseVulture handles unreachable code, ./ prefixes and noise', () => {
  const text = [
    'Installed 1 package in 8ms',
    "./src/x.py:30: unreachable code after 'return' (100% confidence, 2 lines)",
    'not a finding',
  ].join('\n');
  const [c, ...rest] = parseVulture(text);
  assert.equal(rest.length, 0);
  assert.deepEqual(
    { file: c.file, kind: c.kind, name: c.name, line: c.line, confidence: c.confidence },
    { file: 'src/x.py', kind: 'unreachable', name: "after 'return'", line: 30, confidence: 100 },
  );
});

test('parseKnip returns exports and types, ignores dependencies', () => {
  const found = parseKnip(knipReport);
  assert.equal(found.filter((c) => c.kind === 'export').length, 13);
  assert.equal(found.filter((c) => c.kind === 'type').length, 1);
  assert.equal(found.length, 14);
  assert.ok(found.every((c) => c.finder === 'knip' && c.confidence === 100));
  assert.ok(!found.some((c) => c.name.includes('@capacitor')));
});

test('parseKnip reports unused files', () => {
  const found = parseKnip({
    files: ['old.ts'],
    issues: [{ file: 'src/dead.ts', files: [{ name: 'src/dead.ts' }], exports: [], types: [] }],
  });
  assert.deepEqual(
    found.map((c) => [c.kind, c.file, c.name, c.line]),
    [['file', 'old.ts', 'old.ts', 1], ['file', 'src/dead.ts', 'src/dead.ts', 1]],
  );
});

test('scriptTargets reads the function after the colon', () => {
  assert.deepEqual(scriptTargets('[project.scripts]\nforja = "forja.cli:main"\n'), ['main']);
  assert.deepEqual(scriptTargets('[project]\nname = "x"\n'), []);
});

test('runFinders runs vulture and parses its report', async () => {
  const repo = makeRepo({ 'src/app.py': 'def foo(): pass\n' });
  const bin = fakeBins({ uvx: { stdout: vultureText, exit: 3 } });
  const found = await withPath(bin, () => runFinders(repo, loadConfig(repo)));
  assert.equal(found.length, vultureLines.length);
  const argv = calls(bin, 'uvx')[0];
  assert.ok(argv.includes('--ignore-decorators'));
  assert.ok(argv.includes('--min-confidence'));
  assert.ok(!argv.includes('--ignore-names'));
});

test('runFinders passes script targets to vulture', async () => {
  const repo = makeRepo({
    'src/app.py': 'def main(): pass\n',
    'pyproject.toml': '[project.scripts]\nforja = "forja.cli:main"\n',
  });
  const bin = fakeBins({ uvx: { exit: 0 } });
  await withPath(bin, () => runFinders(repo, loadConfig(repo)));
  const argv = calls(bin, 'uvx')[0];
  assert.equal(argv[argv.indexOf('--ignore-names') + 1], 'main');
});

test('runFinders throws FinderError when vulture fails', async () => {
  const repo = makeRepo({ 'src/app.py': 'x = 1\n' });
  const bin = fakeBins({ uvx: { stderr: 'boom', exit: 2 } });
  await withPath(bin, () =>
    assert.rejects(runFinders(repo, loadConfig(repo)), (err) => err instanceof FinderError && /vulture/.test(err.message) && /boom/.test(err.message)),
  );
});

test('runFinders throws FinderError when the tool is missing', async () => {
  const repo = makeRepo({ 'src/app.py': 'x = 1\n' });
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'git-only-bin-'));
  fs.symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), path.join(empty, 'git'));
  const saved = process.env.PATH;
  process.env.PATH = empty;
  try {
    await assert.rejects(runFinders(repo, loadConfig(repo)), FinderError);
  } finally {
    process.env.PATH = saved;
  }
});

test('runFinders skips vulture when only test files are tracked', async () => {
  const repo = makeRepo({ 'tests/test_a.py': 'x = 1\n', 'package.json': '{}' });
  const bin = fakeBins({ uvx: { exit: 0 }, npx: { stdout: '{"issues":[]}', exit: 0 } });
  const found = await withPath(bin, () => runFinders(repo, loadConfig(repo)));
  assert.deepEqual(found, []);
  assert.equal(calls(bin, 'uvx').length, 0);
});

test('runFinders runs knip for a package.json repo and never calls uvx', async () => {
  const repo = makeRepo({ 'package.json': '{}', 'src/a.ts': 'export const a = 1;\n' });
  const bin = fakeBins({ uvx: { exit: 0 }, npx: { stdout: JSON.stringify(knipReport), exit: 1 } });
  const found = await withPath(bin, () => runFinders(repo, loadConfig(repo)));
  assert.equal(found.length, 14);
  assert.equal(calls(bin, 'uvx').length, 0);
  assert.deepEqual(calls(bin, 'npx')[0], ['-y', 'knip', '--reporter', 'json', '--no-progress']);
});

test('runFinders throws FinderError on unparsable knip output or a crash', async () => {
  const repo = makeRepo({ 'package.json': '{}' });
  for (const spec of [{ stdout: 'not json', exit: 1 }, { stderr: 'crash', exit: 2 }]) {
    const bin = fakeBins({ npx: spec });
    await withPath(bin, () => assert.rejects(runFinders(repo, loadConfig(repo)), FinderError));
  }
});

test('a finder past the time limit is killed and fails with a reason that says it timed out', async () => {
  const repo = makeRepo({ 'package.json': '{}' });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hang-bin-'));
  const pidFile = path.join(bin, 'grandchild.pid');
  // npx that starts a grandchild holding the output open, then hangs.
  fs.writeFileSync(path.join(bin, 'npx'), hungScript(pidFile), { mode: 0o755 });
  const saved = finderLimits.timeoutMs;
  let started;
  try {
    started = await untilStarted(pidFile, async (limit) => {
      finderLimits.timeoutMs = limit;
      const timedOut = (err) => err instanceof FinderError && err.message.includes(`knip failed: timed out after ${limit} ms`);
      await withPath(bin, () => assert.rejects(runFinders(repo, loadConfig(repo)), timedOut));
    });
  } finally {
    finderLimits.timeoutMs = saved;
  }
  assert.ok(started.elapsedMs < started.limitMs + 7000, `took ${started.elapsedMs} ms`);
  assert.equal(await goneSoon(started.pid), true, 'the grandchild is still running');
});
