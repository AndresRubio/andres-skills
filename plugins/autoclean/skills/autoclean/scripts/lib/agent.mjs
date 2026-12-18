import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killGroup, minutes } from './proc.mjs';

const PROMPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../prompts');
const CALL_TIMEOUT_MS = 20 * 60_000;

const WRITE_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'];
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'];

// The driver does all git work. A worktree shares refs, local config and hooks with the owner's
// repo, so every git command that writes to them, or to the index, is denied too.
export const DENIED = [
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

// Runs one headless `claude -p` call, with the prompt on stdin. Never rejects: any failure
// resolves { ok: false, error }, and costUsd is whatever the call reported (0 if nothing).
// claude leads its own process group. On a timeout the whole group is killed, and since the call
// reported nothing, it counts at its role's spending cap.
export function callAgent(role, vars, { cwd, timeoutMs = CALL_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    let timer;
    try {
      const spec = ROLES[role];
      if (!spec) throw new Error(`unknown role ${role}`);
      const prompt = renderPrompt(role, vars);
      child = spawn('claude', buildArgs(spec), { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    } catch (err) {
      resolve({ ok: false, output: undefined, costUsd: 0, error: err.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    timer = setTimeout(() => {
      if (child.pid) killGroup(child.pid);
      finish({ ok: false, output: undefined, costUsd: ROLES[role].budgetUsd, error: `claude call timed out after ${minutes(timeoutMs)}` });
    }, timeoutMs);
    child.on('error', (err) => finish({ ok: false, output: undefined, costUsd: 0, error: `could not run claude: ${err.message}` }));
    child.on('close', (code) => {
      let result;
      try {
        result = JSON.parse(stdout);
      } catch {
        finish({ ok: false, output: undefined, costUsd: 0, error: `claude printed non-JSON output (exit ${code}): ${(stderr || stdout).trim().slice(0, 500)}` });
        return;
      }
      const costUsd = typeof result.total_cost_usd === 'number' ? result.total_cost_usd : 0;
      if (result.is_error) {
        const detail = Array.isArray(result.errors) && result.errors.length ? result.errors.join('; ') : result.result;
        finish({ ok: false, output: undefined, costUsd, error: `${result.subtype ?? 'error'}: ${detail ?? ''}`.trim() });
        return;
      }
      if (result.structured_output === undefined || result.structured_output === null) {
        finish({ ok: false, output: undefined, costUsd, error: 'claude result had no structured_output' });
        return;
      }
      finish({ ok: true, output: result.structured_output, costUsd });
    });
  });
}
