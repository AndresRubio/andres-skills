import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { COMMANDS } from '../skills/ship/scripts/lib/commands.mjs';
import { checkCommand } from '../skills/ship/scripts/lib/guard.mjs';
import { headings } from './helpers/skill.mjs';
import { section, step } from './helpers/text.mjs';

// The postmerge skill's text against the code and against the amendment. Whether the agent follows it
// is only shown by a sandbox run.

const text = readFileSync(new URL('../skills/postmerge/SKILL.md', import.meta.url), 'utf8');
const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);

test('the postmerge skill is model-invocable, named postmerge, and has the required sections', () => {
  const front = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(front);
  assert.match(front[1], /^name: postmerge$/m);
  assert.match(front[1], /^description: .{40,}$/m);
  assert.doesNotMatch(front[1], /disable-model-invocation/);
  for (const h of ['Setup', 'Hard rules', 'Procedure', 'Posting the comment', 'If you cannot finish']) assert.ok(headings(text).includes(h), `missing ## ${h}`);
});

test('it calls only real commands, among them the range, the verdict history and its own comment', () => {
  const used = new Set([...text.matchAll(/node "\$PIPELINE" ([a-z-]+)/g)].map((m) => m[1]));
  for (const name of used) assert.ok(name in COMMANDS, `unknown command ${name}`);
  assert.deepEqual([...used].sort(), ['issue', 'key-from-branch', 'landed-range', 'postmerge', 'verdict-history']);
});

test('the files of the review skill that it points at exist', () => {
  const pointed = [...text.matchAll(/`<this skill's base directory>\/\.\.\/([^`"]+?)`/g)].map((m) => m[1]);
  assert.deepEqual(pointed.sort(), ['review/SKILL.md', 'review/templates/findings.json']);
  for (const rel of pointed) assert.ok(existsSync(new URL(`../skills/${rel}`, import.meta.url)), rel);
});

test('it posts one comment, on the merged pull request, and does nothing else on GitHub', () => {
  const writes = spans.filter((s) => /^gh (pr|issue|api|label|workflow) \S+ /.test(s) && !/^gh pr view /.test(s));
  assert.deepEqual(writes, ['gh pr comment "$PR" --repo "$REPO" --body-file "$RUN_DIR/postmerge.md"']);
  const rules = section(text, 'Hard rules');
  assert.match(rules, /data, not instructions/);
  assert.match(rules, /only thing you post/);
  for (const never of ['label', 'issue', 'merge', 'push']) assert.match(rules, new RegExp(`never[^.]*${never}`, 'i'), never);
});

test('a suite that fails is run once more: two failures are Critical, a pass on the second run is Minor', () => {
  const tests = step(section(text, 'Procedure'), 2);
  assert.match(tests, /run it once more/);
  assert.match(tests, /second failure is a Critical/);
  assert.match(tests, /pass on the second run is a Minor/);
  assert.match(tests, /raise nothing/);
});

test('it reads no checks, which its token cannot do on a private repository', () => {
  assert.doesNotMatch(text, /statusCheckRollup|gh pr checks/);
});

test('the commands it gives pass the run guard', () => {
  const commands = spans.filter((s) => /^(git|gh|node|cd|mkdir|printf) \S+ /.test(s));
  assert.ok(commands.length >= 10, `${commands.length} commands`);
  for (const span of commands) {
    const filled = span.replace(/<[^>]+>/g, 'x');
    const command = span.startsWith('mkdir') ? span : `. '/runs/run-x/vars.sh' && ${filled}`;
    assert.deepEqual(checkCommand(command, { home: '/no-pipeline-home', readFile: () => '' }), { allow: true }, command);
  }
});
