import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Writes a fake `claude` into a fresh temp dir and returns the dir (put it on PATH).
// script maps a role to its responses, taken in order, one per call. The role is read from the
// prompt's first line (`autoclean role: <role>`) on stdin. A response may carry:
//   edits: [{ file, from?, to?, delete? }]  applied in the cwd (from/to replace text, to alone writes the file)
//   run:   a command for `sh -c` in the cwd
//   output, cost                            the result JSON
//   error                                   the call hit its spending cap: is_error, error_max_budget_usd
//   apiError, terminalReason                the API failed: is_error with subtype success, as claude prints it,
//                                           and the reason it ended (api_error when not given)
//   crash                                   exits 137 with no output, as a killed claude does
//   noCost                                  leaves total_cost_usd out of the result JSON
// Each call logs { argv, role, cwd } as one JSON line to <dir>/claude.calls. A role with no
// response left prints an error result and exits 1.
export function fakeClaude(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(script));
  const body = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const dir = ${JSON.stringify(dir)};
const stdin = fs.readFileSync(0, 'utf8');
const role = (/^autoclean role: (\\S+)/.exec(stdin) || [])[1] || 'unknown';
fs.appendFileSync(path.join(dir, 'claude.calls'), JSON.stringify({ argv: process.argv.slice(2), role, cwd: process.cwd() }) + '\\n');
const counter = path.join(dir, 'count-' + role);
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
fs.writeFileSync(counter, String(n + 1));
const response = (JSON.parse(fs.readFileSync(path.join(dir, 'script.json'), 'utf8'))[role] || [])[n];
const print = (o) => process.stdout.write(JSON.stringify({ type: 'result', result: '', ...o }) + '\\n');
if (!response) {
  print({ subtype: 'error_during_execution', is_error: true, errors: ['fake claude has no response ' + n + ' for ' + role], total_cost_usd: 0 });
  process.exit(1);
}
for (const e of response.edits || []) {
  const file = path.join(process.cwd(), e.file);
  if (e.delete) fs.rmSync(file, { force: true });
  else if (e.from !== undefined) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(e.from, () => e.to));
  else { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, e.to); }
}
if (response.run) spawnSync('sh', ['-c', response.run], { cwd: process.cwd(), stdio: 'ignore' });
if (response.crash) process.exit(137);
const cost = response.noCost ? undefined : response.cost ?? 0;
if (response.error) {
  print({ subtype: 'error_max_budget_usd', is_error: true, errors: [response.error], total_cost_usd: cost });
  process.exit(1);
}
if (response.apiError) {
  print({ subtype: 'success', is_error: true, terminal_reason: response.terminalReason ?? 'api_error', result: response.apiError, total_cost_usd: cost });
  process.exit(1);
}
print({ subtype: 'success', is_error: false, structured_output: response.output, total_cost_usd: cost });
`;
  fs.writeFileSync(path.join(dir, 'claude'), body, { mode: 0o755 });
  return dir;
}
