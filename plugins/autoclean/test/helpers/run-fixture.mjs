// The repo, finders and agents the run tests share: two Python files with one dead function each,
// a fake vulture that reports what is still there, and fake claude and gh binaries.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../../skills/autoclean/scripts/lib/git.mjs';
import { REVIEWERS } from '../../skills/autoclean/scripts/lib/agent.mjs';
import { fakeClaude } from './fake-claude.mjs';
import { fakeGh } from './fake-bin.mjs';

// PATH as the test process started with it. onPath puts the fakes in front of it.
export const realPath = process.env.PATH;

export const DATE = '2026-12-18';
// The two candidates sit in different files, so dropping either commit leaves the other one to
// cherry-pick cleanly.
export const APP = 'def used():\n    return 1\n\n\ndef old_one():\n    return 2\n\n\nprint(used())\n';
export const OTHER = 'def old_two():\n    return 3\n\n\nVALUE = 4\n';
export const files = (config = { check: 'true', setup: null }) => ({ 'app.py': APP, 'other.py': OTHER, '.claude/autoclean.json': JSON.stringify(config) });
export const ENTRIES = [
  { file: 'app.py', line: 5, name: 'old_one' },
  { file: 'other.py', line: 1, name: 'old_two' },
];
export const KEY_ONE = 'vulture:function:app.py:old_one';
export const KEY_TWO = 'vulture:function:other.py:old_two';
export const REMOVED = { action: 'removed', reason: 'unused' };
export const removeOne = { output: REMOVED, edits: [{ file: 'app.py', from: 'def old_one():\n    return 2\n\n\n', to: '' }], cost: 0.2 };
export const removeTwo = { output: REMOVED, edits: [{ file: 'other.py', from: 'def old_two():\n    return 3\n\n\n', to: '' }], cost: 0.3 };

// A fake `uvx` that logs its argv and cwd and prints a vulture line for each entry whose `def <name>` is still in its file,
// so the static check after a removal sees it gone. With `exit`, it fails instead.
export function fakeUvx(entries, { exit = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-uvx-'));
  const body = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'uvx.calls'))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
const exit = ${JSON.stringify(exit)};
if (exit !== null) { process.stderr.write('vulture crashed\\n'); process.exit(exit); }
let out = '';
for (const e of ${JSON.stringify(entries)}) {
  const file = path.join(process.cwd(), e.file);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('def ' + e.name + '(')) {
    out += e.file + ':' + e.line + ": unused function '" + e.name + "' (60% confidence)\\n";
  }
}
process.stdout.write(out);
process.exit(out ? 3 : 0);
`;
  fs.writeFileSync(path.join(dir, 'uvx'), body, { mode: 0o755 });
  return dir;
}

// A fake `claude` in front of fakeClaude: reviewer calls answer with a verdict for every commit
// named in the prompt (failing those whose key is in failKeys, leaving out those in omitKeys for
// omitRole, failing the whole call for errorRole, and failing the first call of outageRole the way
// an API outage does). The only-deletes reviewer first runs
// reviewerRun with `sh -c` when it is set. Every other role goes to fakeClaude. Every call is
// logged to <dir>/claude.calls.
export function fakeAgents(script, { failKeys = [], errorRole = null, outageRole = null, omitKeys = [], omitRole = null, reviewerRun = null } = {}) {
  const inner = fakeClaude(script);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-agents-'));
  const body = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const stdin = fs.readFileSync(0, 'utf8');
const role = (/^autoclean role: (\\S+)/.exec(stdin) || [])[1] || 'unknown';
fs.appendFileSync(${JSON.stringify(path.join(dir, 'claude.calls'))}, JSON.stringify({ role, cwd: process.cwd() }) + '\\n');
if (${JSON.stringify(REVIEWERS)}.includes(role)) {
  const print = (o) => process.stdout.write(JSON.stringify({ type: 'result', result: '', total_cost_usd: 0.05, ...o }) + '\\n');
  if (role === ${JSON.stringify(errorRole)}) { print({ subtype: 'error_max_budget_usd', is_error: true, errors: ['over budget'] }); process.exit(1); }
  const outage = ${JSON.stringify(path.join(dir, 'outage-over'))};
  if (role === ${JSON.stringify(outageRole)} && !fs.existsSync(outage)) {
    fs.writeFileSync(outage, '');
    print({ subtype: 'success', is_error: true, terminal_reason: 'api_error', result: 'API Error: Overloaded' });
    process.exit(1);
  }
  if (role === 'only-deletes' && ${JSON.stringify(reviewerRun)}) spawnSync('sh', ['-c', ${JSON.stringify(reviewerRun)}], { stdio: 'ignore' });
  const fail = ${JSON.stringify(failKeys)};
  const omit = role === ${JSON.stringify(omitRole)} ? ${JSON.stringify(omitKeys)} : [];
  const verdicts = [];
  for (const m of stdin.matchAll(/"commit":"([0-9a-f]{40})","key":"([^"]+)"/g)) {
    if (omit.includes(m[2])) continue;
    const bad = fail.includes(m[2]);
    verdicts.push({ commit: m[1], pass: !bad, reason: bad ? 'removed too much' : 'fine' });
  }
  print({ subtype: 'success', is_error: false, structured_output: { verdicts } });
  process.exit(0);
}
const res = spawnSync(${JSON.stringify(path.join(inner, 'claude'))}, process.argv.slice(2), { input: stdin, stdio: ['pipe', 'inherit', 'inherit'] });
process.exit(res.status ?? 1);
`;
  fs.writeFileSync(path.join(dir, 'claude'), body, { mode: 0o755 });
  return dir;
}

export const NO_PRS = { 'pr list --state closed': [], 'pr list --state open': [], 'pr create': 'raw:https://github.com/x/y/pull/7\n' };

export function onPath({ entries = ENTRIES, uvxExit = null, script = { cleaner: [removeOne, removeTwo] }, review = {}, gh = NO_PRS } = {}) {
  const bins = { uvx: fakeUvx(entries, { exit: uvxExit }), claude: fakeAgents(script, review), gh: fakeGh(gh) };
  process.env.PATH = [bins.uvx, bins.claude, bins.gh, realPath].join(path.delimiter);
  return bins;
}

export const autocleanBranches = (dir) => git(dir, 'branch', '--list', 'autoclean/*', '--format=%(refname:short)').split('\n').filter(Boolean);
