import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const plugin = read('../.claude-plugin/plugin.json');
const pkg = read('../package.json');

test('plugin.json and package.json declare the same version', () => {
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.version, plugin.version);
});
