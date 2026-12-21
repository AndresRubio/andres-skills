import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { renderWorkflow, installFiles, defaultVars, LABELS } from '../skills/ship/scripts/lib/setup.mjs';
import { validateConfig } from '../skills/ship/scripts/lib/config.mjs';
import { tempDir, writeFiles } from './helpers/git.mjs';
import { runCli } from './helpers/cli.mjs';

test('renderWorkflow fills every placeholder and rejects unknown or missing ones', () => {
  const out = renderWorkflow('repo: {{PLUGIN_REPO}} slug: {{PLUGIN_REPO_SLUG}} ref: {{PLUGIN_REF}} sub: {{PLUGIN_SUBDIR}} mk: {{MARKETPLACE}} ci: {{CI_WORKFLOWS}} rv: {{CI_WORKFLOWS_WITH_REVIEW}}', { PLUGIN_REPO: 'https://x/y.git', PLUGIN_REPO_SLUG: 'x/y', PLUGIN_REF: 'v1', PLUGIN_SUBDIR: 'p/', MARKETPLACE: 'm', CI_WORKFLOWS: '[CI, Lint]', CI_WORKFLOWS_WITH_REVIEW: '[CI, Lint, pipeline-review]' });
  assert.equal(out, 'repo: https://x/y.git slug: x/y ref: v1 sub: p/ mk: m ci: [CI, Lint] rv: [CI, Lint, pipeline-review]');
  assert.throws(() => renderWorkflow('{{NOPE}}', defaultVars()), /unknown placeholder NOPE/);
  assert.throws(() => renderWorkflow('{{PLUGIN_REF}}', { ...defaultVars(), PLUGIN_REF: undefined }), /PLUGIN_REF/);
});

test('defaultVars pins the plugin ref to the current version and points at andres-skills', () => {
  const v = defaultVars();
  assert.match(v.PLUGIN_REF, /^issue-pipeline--v\d+\.\d+\.\d+$/);
  assert.equal(v.PLUGIN_REPO, 'https://github.com/AndresRubio/andres-skills.git');
  assert.equal(v.PLUGIN_REPO_SLUG, 'AndresRubio/andres-skills');
  assert.equal(v.PLUGIN_SUBDIR, 'plugins/issue-pipeline/');
  assert.equal(v.MARKETPLACE, 'andres-skills');
  assert.equal(v.CI_WORKFLOWS, '[CI]');
  assert.equal(v.CI_WORKFLOWS_WITH_REVIEW, '[CI, pipeline-review]');
});

test('installFiles writes five workflows and a config, never overwriting without --force', () => {
  const root = tempDir();
  const r = installFiles(root, defaultVars(), {});
  assert.deepEqual(r.written.sort(), ['.claude/pipeline.json', '.github/workflows/pipeline-postmerge.yml', '.github/workflows/pipeline-ready.yml', '.github/workflows/pipeline-review.yml', '.github/workflows/pipeline-score.yml', '.github/workflows/pipeline-ship.yml']);
  assert.ok(validateConfig(JSON.parse(readFileSync(path.join(root, '.claude/pipeline.json'), 'utf8'))));
  for (const f of r.written) assert.doesNotMatch(readFileSync(path.join(root, f), 'utf8'), /\{\{[A-Z_]+\}\}/, `${f} still has a placeholder`);
  writeFiles(root, { '.github/workflows/pipeline-ship.yml': 'custom\n' });
  const again = installFiles(root, defaultVars(), {});
  assert.deepEqual(again.written, []);
  assert.equal(again.skipped.length, 6);
  assert.equal(readFileSync(path.join(root, '.github/workflows/pipeline-ship.yml'), 'utf8'), 'custom\n');
  const forced = installFiles(root, defaultVars(), { force: true });
  assert.deepEqual(forced.written.sort(), ['.github/workflows/pipeline-postmerge.yml', '.github/workflows/pipeline-ready.yml', '.github/workflows/pipeline-review.yml', '.github/workflows/pipeline-score.yml', '.github/workflows/pipeline-ship.yml']);
  assert.deepEqual(forced.skipped, ['.claude/pipeline.json']);
  assert.notEqual(readFileSync(path.join(root, '.github/workflows/pipeline-ship.yml'), 'utf8'), 'custom\n');
  writeFiles(root, { '.claude/pipeline.json': '{"mine":true}\n' });
  installFiles(root, defaultVars(), { force: true });
  assert.equal(readFileSync(path.join(root, '.claude/pipeline.json'), 'utf8'), '{"mine":true}\n');
});

test('LABELS are the seven Phase 2a labels', () => {
  assert.deepEqual(LABELS.map((l) => l.name).sort(), ['needs-decision', 'needs-local', 'pipeline', 'pipeline-fix', 'pipeline-go', 'pipeline-working', 'ready']);
  for (const l of LABELS) { assert.match(l.color, /^[0-9a-f]{6}$/); assert.ok(l.description.length > 10); }
});

test('CLI setup renders with overrides', () => {
  const root = tempDir();
  const r = runCli(['setup', '--repo-root', root, '--plugin-ref', 'issue-pipeline--v9.9.9', '--ci-workflows', 'CI,Lint']);
  assert.equal(r.code, 0, r.stderr);
  const ready = readFileSync(path.join(root, '.github/workflows/pipeline-ready.yml'), 'utf8');
  assert.match(ready, /clone --quiet --depth 1 --branch issue-pipeline--v9\.9\.9 /);
  assert.match(ready, /workflows: \[CI, Lint, pipeline-review\]/);
  assert.equal(existsSync(path.join(root, '.claude/pipeline.json')), true);
});

test('the starter config leaves post-merge review off, for the owner to turn on', () => {
  const starter = JSON.parse(readFileSync(new URL('../templates/pipeline.json', import.meta.url), 'utf8'));
  assert.equal(validateConfig(starter).postMergeReview, false);
});

const doc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('setup skill: installs the Claude GitHub App before the secrets, and PIPELINE_TOKEN is required, not an App token', () => {
  const text = doc('skills/setup/SKILL.md');
  const steps = text.split('## Steps')[1].split('\n## ')[0];
  const app = steps.indexOf('/install-github-app');
  const secrets = steps.indexOf('CLAUDE_CODE_OAUTH_TOKEN');
  assert.ok(app > 0 && app < secrets, 'the Claude GitHub App step must come before the secrets step');
  assert.match(steps, /https:\/\/github\.com\/apps\/claude/);
  assert.match(steps, /claude\[bot\]/);
  assert.match(steps, /`PIPELINE_TOKEN`[^\n]*required/i);
  assert.match(steps, /contents: write[^\n]*issues: write[^\n]*pull-requests: write/);
  assert.match(steps, /start no workflows/);
  assert.match(steps, /checks: read/);
  assert.doesNotMatch(text, /GitHub App token/);
  assert.doesNotMatch(text, /`PIPELINE_TOKEN` is optional|Optional second secret/);
});

test('README: names both secrets and the Claude GitHub App, and says the workflows load the pinned checkout', () => {
  const text = doc('README.md');
  const wf = text.split('## Workflows')[1].split('\n## ')[0];
  assert.match(wf, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.match(wf, /PIPELINE_TOKEN/);
  assert.match(wf, /\/install-github-app/);
  assert.match(wf, /checks: read/);
  assert.doesNotMatch(wf, /The one secret/);
  assert.match(wf, /pinned checkout[^\n]*not[^\n]*marketplace/);
  assert.doesNotMatch(text, /GitHub App token/);
});
