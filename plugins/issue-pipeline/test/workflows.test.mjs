import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { renderWorkflow, defaultVars } from '../skills/ship/scripts/lib/setup.mjs';
import { tempDir } from './helpers/git.mjs';
import { find } from './helpers/text.mjs';

const tpl = (name) => readFileSync(new URL(`../templates/github/${name}`, import.meta.url), 'utf8');
const rendered = (name) => renderWorkflow(tpl(name), defaultVars());

// The Claude step names the action by commit, with its release in a comment. A commit that no release
// has yet is named the way `git describe` does: the last release, the commits since then and the start
// of its own hash, as in v1.0.298-24-ga1c1ca95.
const CLAUDE_USES = String.raw`uses: anthropics\/claude-code-action@[0-9a-f]{40} # v\d+\.\d+\.\d+(?:-\d+-g[0-9a-f]{8})?`;
const CLAUDE_WORKFLOWS = ['pipeline-ship.yml', 'pipeline-review.yml', 'pipeline-score.yml', 'pipeline-postmerge.yml'];
const ALL_WORKFLOWS = [...CLAUDE_WORKFLOWS, 'pipeline-ready.yml'];

test('every Claude step pins the action to one commit, never to a tag that can move', () => {
  // The tag @v1 moved four times on 2026-11-12, and one of those builds started denying node and
  // npm on pull requests opened by a bot, which broke the reviews with no change on this side.
  // With a commit, the action changes only when a plugin version changes this line.
  const refs = CLAUDE_WORKFLOWS.map((name) => {
    const uses = [...rendered(name).matchAll(/^\s+uses: anthropics\/claude-code-action@(.*)$/gm)].map((m) => m[1]);
    assert.equal(uses.length, 1, `${name}: one Claude step`);
    const pin = uses[0].match(/^([0-9a-f]{40}) # v\d+\.\d+\.\d+(?:-\d+-g([0-9a-f]{8}))?$/);
    assert.ok(pin, `${name}: a full commit and its release`);
    if (pin[2]) assert.equal(pin[2], pin[1].slice(0, 8), `${name}: the comment names the commit it stands beside`);
    assert.match(tpl(name), /change this line in the four pipeline workflows/, name);
    return uses[0];
  });
  assert.equal(new Set(refs).size, 1, 'the four workflows run the same build');
});

test('pipeline-review: job and check are both named pipeline-review; it never approves; the status step runs unless cancelled', () => {
  const t = rendered('pipeline-review.yml');
  assert.match(t, /^name: pipeline-review$/m);
  assert.match(t, /^  pipeline-review:\n    name: pipeline-review$/m);
  assert.match(t, /allowed_bots: "claude\[bot\]"/);
  assert.match(t, /prompt: "\/issue-pipeline:review \$\{\{ github\.event\.pull_request\.number \}\} --head \$\{\{ github\.event\.pull_request\.head\.sha \}\}"/);
  assert.match(t, /--model claude-fable-5-2/);
  assert.match(t, /--disallowedTools .*Bash\(gh pr review:\*\)/);
  assert.match(t, /if: \$\{\{ !cancelled\(\) \}\}\n[\s\S]*?run: node .*pipeline\.mjs" verdict-status .* --post-missing/);
  assert.doesNotMatch(t, /always\(\)/);
  assert.match(t, /head\.repo\.full_name == github\.repository/);
  assert.match(t, /ISSUE_PIPELINE_GUARD: '1'/);
  assert.doesNotMatch(t, /gh pr review --approve/);
});

test('pipeline-ready: deterministic, no AI, right triggers and permissions, concurrency not cancelled', () => {
  const t = rendered('pipeline-ready.yml');
  assert.match(t, /workflow_run:\n\s+workflows: \[CI, pipeline-review\]\n\s+types: \[completed\]/);
  assert.match(t, /pull_request:\n\s+types: \[labeled, unlabeled, synchronize, reopened, closed\]/);
  assert.match(t, /schedule:\n\s+- cron: '\*\/30 \* \* \* \*'/);
  assert.match(t, /cancel-in-progress: false/);
  assert.match(t, /contents: write\n\s+pull-requests: write\n\s+issues: write/);
  assert.doesNotMatch(t, /claude-code-action/);
  assert.doesNotMatch(t, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.match(t, /pipeline\.mjs" ready --repo-root \. --repo \$\{\{ github\.repository \}\}$/m);
  assert.doesNotMatch(t, /--config-file|pipeline\.mjs config/);
  assert.match(t, /git remote set-head origin --auto/);
  assert.match(t, /GH_TOKEN: \$\{\{ secrets\.PIPELINE_TOKEN \|\| github\.token \}\}/);
});

test('pipeline-ship: routes with lane-target, runs the action only when run is true, sets lane, guard and CI', () => {
  const t = rendered('pipeline-ship.yml');
  assert.match(t, /issues:\n\s+types: \[labeled\]/);
  assert.match(t, /issue_comment:\n\s+types: \[created\]/);
  assert.match(t, /pipeline\.mjs" lane-target --event-file "\$GITHUB_EVENT_PATH" --event-name "\$\{\{ github\.event_name \}\}" --repo/);
  assert.match(t, /if: needs\.route\.outputs\.run == 'true'/);
  assert.match(t, /prompt: \$\{\{ needs\.route\.outputs\.prompt \}\}/);
  assert.match(t, /ISSUE_PIPELINE_LANE: github/);
  assert.match(t, /ISSUE_PIPELINE_GUARD: '1'/);
  assert.match(t, /CI: 'true'/);
  assert.match(t, /concurrency:\n\s+group: \$\{\{ needs\.route\.outputs\.concurrency \}\}/);
  assert.doesNotMatch(t, /^concurrency:/m);
  assert.equal((t.match(/actions\/setup-node@v4/g) || []).length, 2);
  assert.match(t, /--disallowedTools .*Bash\(gh pr merge:\*\)/);
});

test('no workflow edits .github/workflows or merges', () => {
  for (const name of ALL_WORKFLOWS) {
    // The --disallowedTools lists name `gh pr merge` in order to forbid it; only invocations count.
    const t = rendered(name).split('\n').filter((line) => !/--disallowedTools/.test(line)).join('\n');
    assert.doesNotMatch(t, /gh pr merge/, name);
    assert.doesNotMatch(t, /update-branch.*--force/, name);
  }
});

test('ship and review jobs set origin/HEAD right after the target-repo checkout (config reads the default branch)', () => {
  const ship = rendered('pipeline-ship.yml');
  const shipJob = ship.slice(ship.indexOf('\n  ship:\n'));
  // The ship job notes its start time first; the checkout is still followed at once by set-head.
  assert.match(shipJob, /\n      - uses: actions\/checkout@v4\n        with:\n          fetch-depth: 0\n      - run: git remote set-head origin --auto\n/);
  const review = rendered('pipeline-review.yml');
  assert.match(review, /steps:\n      - uses: actions\/checkout@v4\n        with:\n          fetch-depth: 0\n          ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}\n      - run: git remote set-head origin --auto\n/);
});

test('pipeline-ready warns when PIPELINE_TOKEN is missing, before deciding, and still falls back to the default token', () => {
  const t = rendered('pipeline-ready.yml');
  const warn = t.indexOf('PIPELINE_TOKEN is not set; branch updates will not trigger workflows');
  assert.ok(warn > 0, 'missing warning');
  assert.ok(warn < t.indexOf('name: Decide and act'), 'the warning must come before Decide and act');
  // The secrets context is not available in a step-level if:, so the check runs in the shell.
  assert.match(t, /PIPELINE_TOKEN_SET: \$\{\{ secrets\.PIPELINE_TOKEN != '' \}\}/);
  assert.match(t, /if \[ "\$PIPELINE_TOKEN_SET" != "true" \]; then echo "::warning::PIPELINE_TOKEN is not set/);
  assert.doesNotMatch(t, /^\s+if: .*secrets\./m);
  assert.doesNotMatch(t, /GitHub App token/);
  assert.match(t, /GH_TOKEN: \$\{\{ secrets\.PIPELINE_TOKEN \|\| github\.token \}\}/);
});

// Checked out inside the workspace, the plugin's own tests are collected by the repo's test runner:
// on the first sandbox run a plain `npm test` failed with 59 files that were not the repo's.
test('every workflow clones the pinned plugin outside the workspace and calls its CLI from there', () => {
  const home = '$RUNNER_TEMP/issue-pipeline-plugin';
  for (const name of ALL_WORKFLOWS) {
    const t = rendered(name);
    assert.doesNotMatch(t, /\.issue-pipeline-plugin/, name);
    assert.doesNotMatch(t, /repository: AndresRubio\/andres-skills/, name);
    assert.ok(t.includes(`run: git -c advice.detachedHead=false clone --quiet --depth 1 --branch ${defaultVars().PLUGIN_REF} https://github.com/AndresRubio/andres-skills.git "${home}"`), name);
    for (const line of t.split('\n').filter((l) => /pipeline\.mjs/.test(l))) {
      assert.ok(line.includes(`node "${home}/plugins/issue-pipeline/skills/ship/scripts/pipeline.mjs" `), `${name}: ${line.trim()}`);
    }
  }
});

// The plugins the README requires, whose skills the ship stages name: folder and repository.
const SHIP_PLUGINS = { superpowers: 'https://github.com/obra/superpowers.git', 'mattpocock-skills': 'https://github.com/mattpocock/skills.git' };
const PLUGIN_STEP = '- name: Fetch the plugins the stages use';
const pluginScript = () => find(rendered('pipeline-ship.yml'), new RegExp(`^ {6}${PLUGIN_STEP}\\n {8}run: \\|\\n((?: {10}.*\\n)+)`, 'm')).replace(/^ {10}/gm, '');

test('the ship job fetches the plugins its stages use at a pinned commit, before Claude starts; nothing else does', () => {
  const pins = [...pluginScript().matchAll(/^fetch_plugin (\S+) (\S+) [0-9a-f]{40} # v\d+\.\d+\.\d+$/gm)].map(([, dir, url]) => [dir, url]);
  assert.deepEqual(pins, Object.entries(SHIP_PLUGINS));
  const t = rendered('pipeline-ship.yml');
  const [job, step, claude] = ['\n  ship:\n', PLUGIN_STEP, 'uses: anthropics/claude-code-action@'].map((text) => t.indexOf(text));
  assert.ok(job < step && step < claude, 'in the ship job, before Claude');
  // The route job runs no agent, and the review, score and postmerge skills name no other plugin.
  for (const text of [t.slice(0, job), ...ALL_WORKFLOWS.filter((name) => name !== 'pipeline-ship.yml').map(rendered)]) {
    assert.doesNotMatch(text, /superpowers|mattpocock/);
  }
});

test('the plugin step checks each commit out under RUNNER_TEMP, and fails when one cannot be fetched', () => {
  // A stand-in git that logs its arguments and refuses a command containing FAIL_ON.
  const bin = tempDir('bin-');
  writeFileSync(path.join(bin, 'git'), '#!/bin/sh\necho "$*" >> "$RUNNER_TEMP/git.log"\ncase "$*" in *"$FAIL_ON"*) exit 128;; esac\n');
  chmodSync(path.join(bin, 'git'), 0o755);
  const run = (failOn) => {
    const temp = tempDir('runner-');
    // GitHub runs a step that names no shell with `bash -e`.
    const { status } = spawnSync('bash', ['-e', '-c', pluginScript()], { env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp, FAIL_ON: failOn } });
    return { status, temp };
  };
  const ok = run('no such argument');
  assert.equal(ok.status, 0);
  const shas = pluginScript().match(/[0-9a-f]{40}/g) ?? [];
  assert.equal(new Set(shas).size, 2);
  const expected = Object.entries(SHIP_PLUGINS).flatMap(([dir, url], i) => [
    `init --quiet ${ok.temp}/${dir}`,
    `-C ${ok.temp}/${dir} fetch --quiet --depth 1 ${url} ${shas[i]}`,
    `-C ${ok.temp}/${dir} -c advice.detachedHead=false checkout --quiet ${shas[i]}`,
  ]);
  assert.deepEqual(readFileSync(path.join(ok.temp, 'git.log'), 'utf8').trim().split('\n'), expected);
  for (const url of Object.values(SHIP_PLUGINS)) assert.equal(run(`--depth 1 ${url}`).status, 128, url);
});

test('the agent lanes and the post-merge review run at --effort high, never max (token-leaks amendment D)', () => {
  for (const name of ['pipeline-ship.yml', 'pipeline-review.yml', 'pipeline-postmerge.yml']) {
    const t = rendered(name);
    assert.match(t, /claude_args: \|\n(?:\s+--[^\n]+\n)*\s+--effort high\n/, name);
    assert.doesNotMatch(t, /--effort max/, name);
  }
});

test('pipeline-ship: a dispatch names an issue or a pull request, and nothing starts it from a pull request event', () => {
  const t = rendered('pipeline-ship.yml');
  assert.match(t, /^  workflow_dispatch:\n    inputs:\n      issue:\n        description: .*\n        required: false\n        type: string\n      pr:\n        description: .*\n        required: false\n        type: string\n/m);
  assert.doesNotMatch(t, /^  pull_request/m);
});

test('pipeline-ready: the sweep runs on schedule, by hand and on a merged pipeline/* PR, and may dispatch workflows', () => {
  const t = rendered('pipeline-ready.yml');
  assert.match(t, /^  actions: write$/m);
  assert.match(t, /- name: Sweep deferred and waiting issues\n\s+if: \$\{\{ !cancelled\(\) && \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch' \|\| \(github\.event_name == 'pull_request' && github\.event\.action == 'closed' && github\.event\.pull_request\.merged && startsWith\(github\.event\.pull_request\.head\.ref, 'pipeline\/'\)\)\) \}\}/);
  assert.match(t, /pipeline\.mjs" sweep --repo-root \. --repo \$\{\{ github\.repository \}\}/);
  const [readyAt, sweepAt] = [t.indexOf('pipeline.mjs" ready'), t.indexOf('pipeline.mjs" sweep')];
  assert.ok(readyAt !== -1 && readyAt < sweepAt, 'the sweep runs after the readiness pass');
});

test('pipeline-score: dispatched only, validates its input, haiku at low effort, never merges or pushes', () => {
  const t = rendered('pipeline-score.yml');
  assert.match(t, /^on:\n  workflow_dispatch:\n    inputs:\n      pr:/m);
  assert.doesNotMatch(t.slice(t.indexOf('\non:'), t.indexOf('\npermissions:')), /pull_request|issues|schedule/);
  assert.match(t, /case "\$PR" in ''\|\*\[!0-9\]\*\) exit 1;; esac/);
  assert.match(t, /prompt: "\/issue-pipeline:score \$\{\{ inputs\.pr \}\}"/);
  assert.match(t, /--model haiku/);
  assert.match(t, /--effort low/);
  assert.match(t, /--disallowedTools .*Bash\(gh pr merge:\*\).*Bash\(git push:\*\)/);
  assert.match(t, /contents: read\n\s+pull-requests: write/);
});

test('pipeline-ship: the effort recorded in run.json matches the --effort it runs with', () => {
  const t = rendered('pipeline-ship.yml');
  const flag = t.match(/claude_args: \|[\s\S]*?--effort (\w+)/)[1];
  const step = t.match(/- name: Run the pipeline\n[\s\S]*?\n {8}env:\n((?: {10}.*\n|\s*\n)+)/)[1];
  assert.match(step, new RegExp(`^ {10}ISSUE_PIPELINE_EFFORT: '?${flag}'?$`, 'm'));
});

test('pipeline-ship allows both claude[bot] and github-actions[bot], which a sweep dispatch with the default token runs as', () => {
  const t = rendered('pipeline-ship.yml');
  const bots = t.match(/^\s+allowed_bots: "([^"]*)"$/m)[1].split(',');
  assert.deepEqual(bots, ['claude[bot]', 'github-actions[bot]']);
});

test('the workflows pipeline-ready dispatches allow github-actions[bot], which a dispatch without PIPELINE_TOKEN runs as', () => {
  for (const name of ['pipeline-score.yml', 'pipeline-postmerge.yml']) {
    const bots = rendered(name).match(/^\s+allowed_bots: "([^"]*)"$/m)[1].split(',');
    assert.ok(bots.includes('github-actions[bot]'), `${name}: ${bots.join(',')}`);
  }
});

test('pipeline-score blocks gh pr edit like pipeline-review does', () => {
  for (const name of ['pipeline-review.yml', 'pipeline-score.yml']) {
    assert.match(rendered(name), /--disallowedTools .*Bash\(gh pr edit:\*\)/, name);
  }
});

// claude-code-action splits claude_args like a shell: on whitespace, except inside quotes
// (base-action/src/parse-sdk-options.ts). A tool pattern with a space in it must be quoted to arrive whole.
const claudeArgs = (yaml) => {
  const lines = yaml.split('\n');
  const at = lines.findIndex((l) => /^\s*claude_args: \|$/.test(l));
  const indent = lines[at].search(/\S/);
  const end = lines.findIndex((l, i) => i > at && l.trim() !== '' && l.search(/\S/) <= indent);
  return lines.slice(at + 1, end === -1 ? undefined : end).join('\n');
};
const shellWords = (text) => (text.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).map((w) => w.replace(/["']/g, ''));

// The plugin folders that reach the CLI. claude-code-action keeps one value per flag name, the last
// one, unless the flag is in its ACCUMULATING_FLAGS (same file), and --plugin-dir is not. Written as
// --plugin-dir=<path>, each path makes a name of its own, so all of them get through.
const pluginDirs = (yaml) => {
  const words = shellWords(claudeArgs(yaml).replaceAll('${{ runner.temp }}', '$TEMP'));
  const spaced = words.filter((_, i) => words[i - 1] === '--plugin-dir').slice(-1);
  return [...spaced, ...words.filter((w) => w.startsWith('--plugin-dir=')).map((w) => w.slice('--plugin-dir='.length))];
};

test('the agent loads its plugins from the pinned clones, never the marketplace HEAD, and every --plugin-dir survives the action', () => {
  const own = '$TEMP/issue-pipeline-plugin/plugins/issue-pipeline/';
  const expected = {
    'pipeline-ship.yml': [own, ...Object.keys(SHIP_PLUGINS).map((dir) => `$TEMP/${dir}`)],
    'pipeline-review.yml': [own],
    'pipeline-score.yml': [own],
    'pipeline-postmerge.yml': [own],
  };
  for (const [name, dirs] of Object.entries(expected)) {
    assert.doesNotMatch(rendered(name), /plugin_marketplaces:|^\s+plugins:/m, name);
    assert.deepEqual(pluginDirs(rendered(name)), dirs, name);
  }
});

// Claude Code in a headless run denies Bash and file writes unless they are allowed, and then ends
// the session as a success with nothing done. The lists are what each skill needs (spec §6.2).
test('each workflow passes Claude whole flags, the tools its skill needs and the commands it must not run', () => {
  const FLAGS = ['--plugin-dir', '--model', '--effort', '--max-budget-usd', '--allowedTools', '--disallowedTools'];
  const readAndReport = ['Bash', 'Read', 'Write', 'Glob', 'Grep'];
  const noReview = ['Bash(gh pr merge:*)', 'Bash(gh pr review:*)', 'Bash(gh pr edit:*)', 'Bash(git push:*)'];
  // The tools a session could use to end its turn with work still to come. claude-code-action ends
  // the run at the first turn end, so a session that schedules a wake-up or watches for an event
  // never gets to see it. Disallowed tools are taken out of the session's tool list.
  const waits = ['ScheduleWakeup', 'CronCreate', 'Monitor', 'Workflow', 'RemoteTrigger'];
  const expected = {
    'pipeline-ship.yml': {
      allowed: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill', 'Agent', 'Task'],
      disallowed: ['Bash(gh pr merge:*)', 'Bash(gh pr review:*)', 'Bash(git push --force:*)', 'Bash(git push -f:*)', ...waits],
    },
    'pipeline-review.yml': { allowed: readAndReport, disallowed: [...noReview, ...waits] },
    'pipeline-score.yml': { allowed: readAndReport, disallowed: [...noReview, 'Edit', ...waits] },
    'pipeline-postmerge.yml': { allowed: readAndReport, disallowed: [...noReview, 'Bash(gh issue create:*)', 'Bash(gh issue edit:*)', ...waits] },
  };
  for (const [name, { allowed, disallowed }] of Object.entries(expected)) {
    const words = shellWords(claudeArgs(rendered(name)));
    assert.deepEqual(words.filter((w) => w.startsWith('--') && !FLAGS.includes(w.split('=')[0])), [], `${name}: unknown flags`);
    // The values of a flag are the words up to the next flag, each split on commas, as the action reads them.
    const valuesOf = (flag) => {
      const from = words.indexOf(flag) + 1;
      if (from === 0) return [];
      const next = words.findIndex((w, i) => i >= from && w.startsWith('--'));
      return words.slice(from, next === -1 ? undefined : next).flatMap((v) => v.split(','));
    };
    assert.deepEqual(valuesOf('--allowedTools'), allowed, `${name}: allowed tools`);
    assert.deepEqual(valuesOf('--disallowedTools'), disallowed, `${name}: disallowed tools`);
  }
});

test('every Claude step runs with background tasks off, so the session cannot end while it waits', () => {
  // claude-code-action stops reading at the first result message. A headless session that leaves a
  // subagent or a command in the background ends its turn to wait, which sends a result, and the
  // action ends the run there: the ship run on issue 4 of the sandbox stopped that way with the
  // lock held. With background tasks off, a subagent returns inside the turn that dispatched it.
  for (const name of CLAUDE_WORKFLOWS) {
    const step = rendered(name).match(new RegExp(`${CLAUDE_USES}\\n        env:\\n((?:          .*\\n)+?)        with:`));
    assert.ok(step, `${name}: the Claude step has an env block`);
    assert.match(step[1], /^          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1'$/m, name);
  }
});

test('the review may run the code of a pipeline pull request, and only of one', () => {
  // Since 2026-11-12 claude-code-action denies node, npm, shells and other commands that run code
  // from the checkout on a pull request whose author has no write access, and it counts every bot
  // as such an author. The pipeline's pull requests are opened by a bot, so with the default on
  // the review cannot call the pipeline CLI or re-run the evidence (pull requests 28 and 29 of the
  // sandbox ended as human-decision-needed that way). The switch is off only where the workflow
  // has already checked that the branch is the pipeline's own, in this repository.
  const withBlock = (name) => find(rendered(name), new RegExp(`${CLAUDE_USES}\\n        env:\\n(?:          .*\\n)+?        with:\\n((?:          .*\\n)+)`));
  const review = rendered('pipeline-review.yml');
  assert.match(withBlock('pipeline-review.yml'), /^          restrict_untrusted_prs: "false"$/m);
  // The whole condition, word for word: an `||` anywhere in it would let a fork's pipeline/x branch through.
  const jobIf = review.match(/^  pipeline-review:\n    name: pipeline-review\n    if: (.*)$/m)?.[1];
  assert.equal(jobIf, "github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.draft == false && startsWith(github.event.pull_request.head.ref, 'pipeline/')");
  // And the only trigger is pull_request, which runs a fork's pull request without this repository's secrets.
  const triggers = (text) => text.slice(text.indexOf('\non:\n'), text.indexOf('\npermissions:'));
  assert.equal(triggers(review), '\non:\n  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review]\n');
  // The ship job runs on the router's word alone, and the router checks the pull request a fix run is
  // for (lane.test.mjs).
  const ship = rendered('pipeline-ship.yml');
  assert.match(ship, /^  ship:\n    needs: route\n    if: needs\.route\.outputs\.run == 'true'$/m);
  assert.doesNotMatch(triggers(ship), /^  (pull_request|workflow_run)/m);
  // No pull request event starts the other three, so there is nothing to turn off.
  for (const name of ['pipeline-ship.yml', 'pipeline-score.yml', 'pipeline-postmerge.yml']) {
    assert.doesNotMatch(rendered(name), /restrict_untrusted_prs/, name);
    assert.doesNotMatch(rendered(name), /^  pull_request/m, name);
  }
});

test('pipeline-ship checks in code that the session started, against the pipeline home the Claude step used', () => {
  const t = rendered('pipeline-ship.yml');
  assert.match(t, /^      key: \$\{\{ steps\.target\.outputs\.key \}\}$/m);
  assert.match(t, /echo "key=\$\(echo "\$out" \| node -e .*\)\.key.*\)" >> "\$GITHUB_OUTPUT"/);
  const homes = [...t.matchAll(/^\s+ISSUE_PIPELINE_HOME: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(homes, [homes[0], homes[0]], 'the Claude step and the check name the same home');
  // The ship job notes when this attempt began before anything else: every attempt of an Actions run
  // shares one run link, so the check tells them apart by time.
  const ship = t.slice(t.indexOf('\n  ship:\n'));
  const noted = ship.indexOf('run: echo "ATTEMPT_STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_ENV"');
  assert.ok(noted !== -1 && noted < ship.indexOf('uses: actions/checkout@v4'), 'the start time is the first step');
  const afterClaude = t.slice(t.indexOf('uses: anthropics/claude-code-action@'));
  // It runs when the Claude step failed, and when the job timed out or was cancelled: a run that
  // reaches the 150-minute limit is the one most likely to still hold the lock.
  assert.match(afterClaude, /if: \$\{\{ always\(\) \}\}\n\s+env:\n\s+GH_TOKEN: \$\{\{ github\.token \}\}\n[\s\S]*?KEY: \$\{\{ needs\.route\.outputs\.key \}\}\n\s+run: node "\S*pipeline\.mjs" ship-status --home "\$ISSUE_PIPELINE_HOME" --repo \$\{\{ github\.repository \}\} --key "\$KEY" --since "\$ATTEMPT_STARTED" --execution-file "\$RUNNER_TEMP\/claude-execution-output\.json" --post-missing$/m);
});

test('the ship run and the post-merge review keep the session log as an artifact, and only from a private repository', () => {
  const conditions = {
    'pipeline-ship.yml': 'always() && github.event.repository.private',
    'pipeline-postmerge.yml': "always() && github.event.repository.private && steps.merge.outputs.review == 'true'",
  };
  for (const name of ALL_WORKFLOWS) assert.equal((rendered(name).match(/upload-artifact/g) ?? []).length, name in conditions ? 1 : 0, name);
  for (const [name, condition] of Object.entries(conditions)) {
    const t = rendered(name);
    const start = t.indexOf('- name: Keep the session log');
    assert.ok(start > t.indexOf('uses: anthropics/claude-code-action@'), `${name}: after the Claude step`);
    const step = t.slice(start);
    // claude-code-action hides the session because a public repository's logs are public; the
    // artifact would undo that, so it is uploaded only where only collaborators can read it.
    assert.equal(step.match(/^        if: \$\{\{ (.*) \}\}$/m)[1], condition, name);
    assert.match(step, /^        uses: actions\/upload-artifact@v4$/m);
    assert.match(step, /^          path: \$\{\{ runner\.temp \}\}\/claude-execution-output\.json$/m);
    assert.match(step, /^          name: session-log-attempt-\$\{\{ github\.run_attempt \}\}$/m);
    assert.match(step, /^          retention-days: 7$/m);
    assert.match(step, /^          if-no-files-found: ignore$/m);
  }
});

test('pipeline-ready reads checks with the workflow token: checks and statuses read, ISSUE_PIPELINE_CHECKS_TOKEN only on Decide and act', () => {
  const t = rendered('pipeline-ready.yml');
  assert.match(t, /actions: write\n\s+checks: read\n\s+statuses: read\n/);
  const decide = t.slice(t.indexOf('name: Decide and act'), t.indexOf('name: Sweep deferred'));
  assert.match(decide, /ISSUE_PIPELINE_CHECKS_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(decide, /GH_TOKEN: \$\{\{ secrets\.PIPELINE_TOKEN \|\| github\.token \}\}/);
  assert.equal(t.match(/ISSUE_PIPELINE_CHECKS_TOKEN:/g).length, 1);
});

test('pipeline-ship gives fix mode the workflow token for its checks read: checks and statuses read, ISSUE_PIPELINE_CHECKS_TOKEN only on the Claude step', () => {
  const t = rendered('pipeline-ship.yml');
  assert.match(t, /\npermissions:\n  contents: write\n  issues: write\n  pull-requests: write\n  id-token: write\n(?:  #.*\n)*  actions: read\n  checks: read\n  statuses: read\n\njobs:/);
  const run = t.slice(t.indexOf('name: Run the pipeline'), t.indexOf('name: Keep the session log'));
  assert.match(run, /^          ISSUE_PIPELINE_CHECKS_TOKEN: \$\{\{ github\.token \}\}$/m);
  assert.equal(t.match(/ISSUE_PIPELINE_CHECKS_TOKEN:/g).length, 1);
});

// The lines of a workflow's pull_request and pull_request_target triggers, comments left out, whichever
// way YAML lists their types. Empty when it has neither; it throws when `on:` is not a block of events.
function pullRequestTrigger(workflow) {
  const on = workflow.match(/^on:[ \t]*\n((?:(?:[ \t].*)?\n)+)/m)?.[1];
  assert.ok(on, 'the workflow has no `on:` block');
  const lines = on.split('\n').map((line) => line.replace(/(^|\s)#.*$/, '')).filter((line) => line.trim());
  let inside = false;
  return lines.filter((line) => {
    if (/^ {2}\S/.test(line)) inside = /^ {2}["']?pull_request(_target)?["']?:/.test(line);
    return inside;
  }).join('\n');
}

test('no pipeline workflow runs on an edited pull request, so the fix run rewriting the description starts nothing', () => {
  const triggers = Object.fromEntries(ALL_WORKFLOWS.map((name) => [name, pullRequestTrigger(rendered(name))]));
  assert.deepEqual(Object.keys(triggers).filter((name) => triggers[name]).sort(), ['pipeline-ready.yml', 'pipeline-review.yml']);
  for (const [name, trigger] of Object.entries(triggers)) assert.doesNotMatch(trigger, /\bedited\b/, name);
});

const ascending = (text, ...parts) => {
  const found = parts.map((part) => text.indexOf(part));
  assert.ok(found.every((at, i) => at !== -1 && (i === 0 || found[i - 1] < at)), `${parts.join(' | ')}: ${found.join(', ')}`);
};

test('pipeline-ready dispatches the post-merge reviews after the sweep, on the same events, with the same token', () => {
  const t = rendered('pipeline-ready.yml');
  ascending(t, 'pipeline.mjs" ready', 'pipeline.mjs" sweep', 'pipeline.mjs" postmerge-dispatch');
  const stepNamed = (name) => t.slice(t.indexOf(`- name: ${name}`)).split('\n      - ')[0];
  const [sweep, dispatch] = [stepNamed('Sweep deferred and waiting issues'), stepNamed('Dispatch post-merge reviews')];
  const condition = (text) => text.match(/^ {8}if: (.*)$/m)[1];
  assert.equal(condition(dispatch), condition(sweep));
  assert.match(dispatch, /GH_TOKEN: \$\{\{ secrets\.PIPELINE_TOKEN \|\| github\.token \}\}/);
  assert.match(dispatch, /pipeline\.mjs" postmerge-dispatch --repo-root \. --repo \$\{\{ github\.repository \}\}$/m);
});

test('pipeline-postmerge: dispatched only, checks its input, asks for no more than it needs, one run per pull request at a time', () => {
  const t = rendered('pipeline-postmerge.yml');
  assert.equal(t.slice(t.indexOf('\non:\n'), t.indexOf('\npermissions:')), '\non:\n  workflow_dispatch:\n    inputs:\n      pr:\n        description: Merged pull request number to review\n        required: true\n        type: string\n');
  assert.match(t, /case "\$PR" in ''\|\*\[!0-9\]\*\) exit 1;; esac/);
  assert.match(t, /\npermissions:\n  contents: read\n  pull-requests: write\n  issues: read\n  id-token: write\n\nconcurrency:\n  group: pipeline-postmerge-\$\{\{ inputs\.pr \}\}\n  cancel-in-progress: false\n/);
  assert.equal(t.match(/^ *permissions:/gm).length, 1, 'no job widens them');
});

test('pipeline-postmerge: Opus 5.6 with an 8 dollar ceiling, under a limit of its own shorter than the job limit', () => {
  const t = rendered('pipeline-postmerge.yml');
  assert.match(t, /prompt: "\/issue-pipeline:postmerge \$\{\{ inputs\.pr \}\}"/);
  assert.match(t, /^ +--model claude-opus-5-6$/m);
  assert.match(t, /^ +--max-budget-usd 8$/m);
  assert.match(t, /ISSUE_PIPELINE_GUARD: '1'/);
  // A job that reaches its own limit counts as cancelled, and the last step does not run then. So the
  // session has to be stopped first, with time left for that step.
  const job = Number(t.match(/^ {4}timeout-minutes: (\d+)$/m)[1]);
  const session = Number(t.slice(t.indexOf('- name: Review the merge')).match(/^ {8}timeout-minutes: (\d+)$/m)[1]);
  assert.ok(session + 10 <= job, `${session} of ${job} minutes`);
});

test('pipeline-postmerge: the free check runs first and gates every later step, and the last one leaves a comment unless cancelled', () => {
  const t = rendered('pipeline-postmerge.yml');
  ascending(t, 'run: case "$PR"', 'ATTEMPT_STARTED=$(date', 'pipeline.mjs" postmerge-status', 'uses: actions/checkout@v4', 'npm ci', 'uses: anthropics/claude-code-action@', '--post-missing');
  const steps = t.slice(t.indexOf('\n    steps:\n')).split('\n      - ').slice(1);
  const check = steps.findIndex((s) => s.includes('id: merge'));
  assert.match(steps[check], /echo "review=\$\(echo "\$out" \| node -e .*\.review.*\)" >> "\$GITHUB_OUTPUT"/);
  for (const s of steps.slice(check + 1)) assert.match(s, /if: .*steps\.merge\.outputs\.review == 'true'/, s.split('\n')[0]);
  const last = steps.at(-1);
  assert.match(last, /^ {8}if: \$\{\{ !cancelled\(\) && steps\.merge\.outputs\.review == 'true' \}\}$/m);
  assert.match(last, /postmerge-status --repo \$\{\{ github\.repository \}\} --pr "\$PR" --post-missing --since "\$ATTEMPT_STARTED"$/m);
  assert.match(last, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(steps.find((s) => s.startsWith('uses: actions/checkout@v4')), /fetch-depth: 0/);
});
