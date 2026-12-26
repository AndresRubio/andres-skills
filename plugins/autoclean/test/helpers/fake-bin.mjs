import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Writes one executable per name into a fresh temp dir. Each logs its argv, one JSON line per call,
// to <dir>/<name>.calls, prints the canned stdout and stderr, and exits with the canned code.
export function fakeBins(map) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-bin-'));
  for (const [name, { stdout = '', stderr = '', exit = 0 }] of Object.entries(map)) {
    fs.writeFileSync(path.join(dir, `${name}.out`), stdout);
    fs.writeFileSync(path.join(dir, `${name}.err`), stderr);
    const script = [
      '#!/bin/sh',
      `dir=${JSON.stringify(dir)}`,
      `${JSON.stringify(process.execPath)} -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + "\\n")' "$dir/${name}.calls" "$@"`,
      `cat "$dir/${name}.out"`,
      `cat "$dir/${name}.err" >&2`,
      `exit ${exit}`,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
  }
  return dir;
}

export function calls(dir, name) {
  const file = path.join(dir, `${name}.calls`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// A fake `gh` that logs its argv to <dir>/gh.calls like fakeBins and answers from `routes`.
// The route is the argv joined by single spaces, else the longest route key that is a prefix of it,
// else the call exits 1 with "fake gh: no route for <args>". A route value is printed as JSON
// (a string starting with "raw:" is printed as plain text without the prefix);
// { __ghError, __ghExit } makes the call fail with that stderr and exit code.
export function fakeGh(routes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-bin-'));
  const routesFile = path.join(dir, 'routes.json');
  fs.writeFileSync(routesFile, JSON.stringify(routes));
  const script = [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    `const routes = JSON.parse(fs.readFileSync(${JSON.stringify(routesFile)}, 'utf8'));`,
    'const args = process.argv.slice(2);',
    "const key = args.join(' ');",
    `fs.appendFileSync(${JSON.stringify(path.join(dir, 'gh.calls'))}, JSON.stringify(args) + '\\n');`,
    'const match = key in routes ? key : Object.keys(routes).filter((k) => key.startsWith(k)).sort((a, b) => b.length - a.length)[0];',
    "if (match === undefined) { process.stderr.write('fake gh: no route for ' + key + '\\n'); process.exit(1); }",
    'const r = routes[match];',
    "if (r && typeof r === 'object' && '__ghError' in r) { process.stderr.write(r.__ghError + '\\n'); process.exit(r.__ghExit ?? 1); }",
    "process.stdout.write(typeof r === 'string' && r.startsWith('raw:') ? r.slice(4) : JSON.stringify(r));",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'gh'), script, { mode: 0o755 });
  return dir;
}
