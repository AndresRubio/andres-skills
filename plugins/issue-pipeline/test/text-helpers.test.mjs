import test from 'node:test';
import assert from 'node:assert/strict';
import { after, find, section, step } from './helpers/text.mjs';

const TEXT = '# Title\n\n## Steps\n\n1. First.\n   More of it.\n2. Second.\n\n## Empty\n## Rules\n\n- **wait:** hold on\n';

test('the lookups return the text they are asked for', () => {
  assert.equal(section(TEXT, 'Steps'), '\n\n1. First.\n   More of it.\n2. Second.\n');
  assert.equal(section(TEXT, 'Rules'), '\n\n- **wait:** hold on\n');
  assert.equal(step(TEXT, 1), '1. First.\n   More of it.\n');
  assert.equal(after(TEXT, '- **wait:**'), ' hold on\n');
  assert.equal(find(TEXT, /^2\. .*$/m), '2. Second.');
  assert.equal(find(TEXT, /^2\. (\w+)/m), 'Second');
});

// A lookup that answered '' would let every assert.doesNotMatch on its result pass.
test('a lookup that finds nothing throws and names what is missing', () => {
  assert.throws(() => section(TEXT, 'Automatic mode'), /no "## Automatic mode" section/);
  assert.throws(() => step(TEXT, 3), /no step 3/);
  assert.throws(() => after(TEXT, '- **go:**'), /no "- \*\*go:\*\*"/);
  assert.throws(() => find(TEXT, /^9\. .*$/m), /nothing matches \/\^9\\\. \.\*\$\/m/);
  assert.throws(() => find(TEXT, /^2\. (\d+)?/m), /nothing matches/);
});

test('a section that is there but empty is found', () => {
  assert.equal(section(TEXT, 'Empty'), '');
});
