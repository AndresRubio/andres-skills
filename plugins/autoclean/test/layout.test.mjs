import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const spec = readFileSync(new URL('../docs/superpowers/specs/2026-12-18-autoclean-design.md', import.meta.url), 'utf8');
const modules = readdirSync(new URL('../skills/autoclean/scripts/lib/', import.meta.url)).filter((f) => f.endsWith('.mjs')).sort();

// The lines of the spec's layout block that name a module under lib/, one module per line.
function layoutModules() {
  const block = spec.match(/### Layout[^\n]*\n+```\n([\s\S]*?)\n```/);
  assert.ok(block, 'the spec has a layout block');
  const lines = block[1].split('\n');
  const start = lines.findIndex((line) => line.trim() === 'skills/autoclean/scripts/lib/');
  assert.notEqual(start, -1, 'the layout block has a lib/ line');
  const names = [];
  for (const line of lines.slice(start + 1)) {
    const named = line.match(/^ {4}(\S+\.mjs)\s+\S/);
    if (!named) break;
    names.push(named[1]);
  }
  return names;
}

test('the spec\'s layout names every module in lib/, and only those, with what each holds', () => {
  assert.deepEqual([...layoutModules()].sort(), modules);
});
