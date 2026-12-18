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
