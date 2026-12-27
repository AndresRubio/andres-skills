import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAsync, minutes } from './proc.mjs';
import { remoteUrls } from './git.mjs';

const PROMPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../prompts');
const CALL_TIMEOUT_MS = 20 * 60_000;

const WRITE_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'];
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'];

// The driver does all git work. A worktree shares refs, local config and hooks with the owner's
// repo, so every git command that writes to them, or to the index, is denied too. Claude Code
// checks each part of a compound command and sees through an absolute path to git or `env git`,
// but a rule only covers commands that start with its words, so git's options that come before
// the command are denied as well. Tried with real calls on 2026-12-19: without these, `git -C .
// push` and `git --git-dir=.git push` got through. `sh -c "git push"` and a script that runs
// git still get past every rule; agentEnv below stops a push to the owner's remote made that way.
export const DENIED = [
  'Bash(git -C:*)',
  'Bash(git -c:*)',
  'Bash(git --git-dir:*)',
  'Bash(git --git-dir=*)',
  'Bash(git --work-tree:*)',
  'Bash(git --work-tree=*)',
  'Bash(git commit:*)',
  'Bash(git push:*)',
  'Bash(git reset:*)',
  'Bash(git checkout:*)',
  'Bash(git switch:*)',
  'Bash(git stash:*)',
  'Bash(git rebase:*)',
  'Bash(git add:*)',
  'Bash(git branch:*)',
  'Bash(git tag:*)',
  'Bash(git update-ref:*)',
  'Bash(git symbolic-ref:*)',
  'Bash(git config:*)',
  'Bash(git worktree:*)',
  'Bash(git remote:*)',
  'Bash(git fetch:*)',
  'Bash(git pull:*)',
  'Bash(git merge:*)',
  'Bash(git cherry-pick:*)',
  'Bash(git revert:*)',
  'Bash(git restore:*)',
  'Bash(git clean:*)',
  'Bash(git am:*)',
  'Bash(git apply:*)',
  'Bash(git gc:*)',
  'Bash(git prune:*)',
  'Bash(git filter-branch:*)',
  'Bash(git replace:*)',
  'Bash(git notes:*)',
  'Bash(gh:*)',
  'WebFetch',
  'WebSearch',
];

const reviewerSchema = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { commit: { type: 'string' }, pass: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['commit', 'pass', 'reason'],
      },
    },
  },
  required: ['verdicts'],
};

const reviewer = (model, budgetUsd) => ({ model, effort: 'medium', tools: READ_TOOLS, budgetUsd, schema: reviewerSchema });

export const ROLES = {
  cleaner: {
    model: 'sonnet',
    effort: 'medium',
    tools: WRITE_TOOLS,
    budgetUsd: 0.75,
    schema: {
      type: 'object',
      properties: { action: { enum: ['removed', 'skipped'] }, reason: { type: 'string' } },
      required: ['action', 'reason'],
    },
  },
  fixer: {
    model: 'sonnet',
    effort: 'medium',
    tools: WRITE_TOOLS,
    budgetUsd: 0.75,
    schema: {
      type: 'object',
      properties: { changed: { type: 'boolean' }, summary: { type: 'string' } },
      required: ['changed', 'summary'],
    },
  },
  'only-deletes': reviewer('sonnet', 0.5),
  'behaviour-unchanged': reviewer('opus', 1.5),
  'stays-on-list': reviewer('sonnet', 0.5),
  'no-leftovers': reviewer('sonnet', 0.5),
};

export const REVIEWERS = ['only-deletes', 'behaviour-unchanged', 'stays-on-list', 'no-leftovers'];
export const REVIEW_RESERVE_USD = REVIEWERS.reduce((sum, role) => sum + ROLES[role].budgetUsd, 0);

// Fills {{name}} in prompts/<role>.md. A placeholder without a value throws.
export function renderPrompt(role, vars) {
  const template = fs.readFileSync(path.join(PROMPTS_DIR, `${role}.md`), 'utf8');
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (!Object.hasOwn(vars, name)) throw new Error(`prompt ${role}: no value for {{${name}}}`);
    return String(vars[name]);
  });
}

// Where the owner's remotes lead during an agent call: a path that doesn't exist, so git says it
// "does not appear to be a git repository" and names the path.
const NO_REMOTE = '/autoclean-agents-may-not-push/';

// The environment for an agent call in cwd: base, plus git config that rewrites every URL the
// repo's remotes name to NO_REMOTE, for fetch and push alike, after any git config entries base
// already holds. Config from the environment reaches every git command the agent runs, however it
// runs it, and git picks the longest matching rewrite, so a whole URL beats any shorter rewrite in
// the owner's config. A push to the owner's remote then fails through `sh -c`, a script or
// `--no-verify`, while a push to any other URL, such as a test suite's own scratch remote, still
// works. An agent that clears its environment, or spells a URL another way, gets past it. The
// guard catches such a push to a named remote, from the reflog; a push to a URL spelled out leaves
// nothing it can read.
export function agentEnv(cwd, base = process.env) {
  const env = { ...base };
  let count = Number.parseInt(base.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  for (const url of remoteUrls(cwd)) {
    for (const rewrite of ['insteadOf', 'pushInsteadOf']) {
      env[`GIT_CONFIG_KEY_${count}`] = `url.${NO_REMOTE}.${rewrite}`;
      env[`GIT_CONFIG_VALUE_${count}`] = url;
      count += 1;
    }
  }
  if (count > 0) env.GIT_CONFIG_COUNT = String(count);
  return env;
}

function buildArgs(spec) {
  return [
    '-p',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(spec.schema),
    '--max-budget-usd', String(spec.budgetUsd),
    '--no-session-persistence',
    '--setting-sources', 'project',
    '--strict-mcp-config',
    '--model', spec.model,
    '--effort', spec.effort,
    '--tools', ...spec.tools,
    '--allowedTools', ...spec.tools,
    '--disallowedTools', ...DENIED,
  ];
}

const brokenOff = (error, costUsd = 0) => ({ ok: false, output: undefined, costUsd, error, brokeOff: true });

// Runs one headless `claude -p` call, with the prompt on stdin. Never rejects except with
// Stopped: any other failure resolves { ok: false, error }. costUsd is what the call reported. A
// call that ran and reported no cost, since it timed out or crashed, counts at its role's spending
// cap, and one that never started costs 0. claude leads its own process group, and on a timeout
// the whole group is killed. `brokeOff` is true when that failure says nothing about the task the
// agent was given: claude never ran or crashed, the call timed out, or the API failed. It is false
// when the agent's own work ended the call: its spending cap, a prompt that grew too long, or no
// answer in the shape the schema asks for.
export async function callAgent(role, vars, { cwd, timeoutMs = CALL_TIMEOUT_MS }) {
  const spec = ROLES[role];
  if (!spec) return brokenOff(`unknown role ${role}`);
  let prompt;
  try {
    prompt = renderPrompt(role, vars);
  } catch (err) {
    return brokenOff(err.message);
  }
  let env;
  try {
    env = agentEnv(cwd);
  } catch (err) {
    return brokenOff(`could not read the repo's remotes to keep the agent off them: ${err.message}`);
  }
  const res = await runAsync('claude', buildArgs(spec), { cwd, timeoutMs, input: prompt, env });
  if (res.timedOut) return brokenOff(`claude call timed out after ${minutes(timeoutMs)}`, spec.budgetUsd);
  if (res.error) return brokenOff(`could not run claude: ${res.error.message}`);
  let result;
  try {
    result = JSON.parse(res.stdout);
  } catch {
    return brokenOff(`claude printed non-JSON output (exit ${res.status}): ${(res.stderr || res.stdout).trim().slice(0, 500)}`, spec.budgetUsd);
  }
  const costUsd = typeof result.total_cost_usd === 'number' ? result.total_cost_usd : spec.budgetUsd;
  if (result.is_error) {
    const detail = Array.isArray(result.errors) && result.errors.length ? result.errors.join('; ') : result.result;
    // An API error comes with the subtype `success`, which would only confuse the reason.
    const kind = result.subtype === 'success' ? undefined : result.subtype;
    const error = [kind, detail].filter(Boolean).join(': ') || 'claude reported an error with no detail';
    return { ok: false, output: undefined, costUsd, error, brokeOff: result.terminal_reason === 'api_error' };
  }
  if (result.structured_output === undefined || result.structured_output === null) {
    return { ok: false, output: undefined, costUsd, error: 'claude result had no structured_output', brokeOff: false };
  }
  return { ok: true, output: result.structured_output, costUsd };
}
