import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { autocleanHome } from './state.mjs';

export class GitError extends Error {
  constructor(command, stderr, status) {
    super(`${command} failed${status == null ? '' : ` (exit ${status})`}: ${stderr.trim()}`);
    this.name = 'GitError';
    this.command = command;
    this.stderr = stderr;
    this.status = status;
  }
}

// Runs git and returns the raw result, without throwing on a non-zero exit.
function run(cwd, args, { input } = {}) {
  const res = spawnSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.error) throw new GitError(`git ${args.join(' ')}`, res.error.message, null);
  return res;
}

function runChecked(cwd, args, options) {
  const res = run(cwd, args, options);
  if (res.status !== 0) throw new GitError(`git ${args.join(' ')}`, res.stderr || res.stdout, res.status);
  return res.stdout;
}

const splitZ = (out) => out.split('\0').filter(Boolean);

export function git(cwd, ...args) {
  return runChecked(cwd, args).replace(/\n+$/, '');
}

function refExists(repoDir, ref) {
  return run(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0;
}

function originHead(repoDir) {
  const res = run(repoDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return res.status === 0 ? res.stdout.trim().replace(/^origin\//, '') : null;
}

export function defaultBase(repoDir) {
  const remotes = git(repoDir, 'remote').split('\n');
  if (remotes.includes('origin')) {
    git(repoDir, 'fetch', 'origin');
    let branch = originHead(repoDir);
    if (!branch) {
      git(repoDir, 'remote', 'set-head', 'origin', '--auto');
      branch = originHead(repoDir);
    }
    if (!branch) throw new GitError('git symbolic-ref refs/remotes/origin/HEAD', 'origin has no default branch', null);
    return { remote: true, branch, ref: `origin/${branch}` };
  }
  for (const name of ['main', 'master']) {
    if (refExists(repoDir, `refs/heads/${name}`)) return { remote: false, branch: name, ref: name };
  }
  const branch = git(repoDir, 'branch', '--show-current');
  if (!branch) throw new GitError('git branch --show-current', 'no main or master branch, and HEAD is detached', null);
  return { remote: false, branch, ref: branch };
}

const MAX_WORKTREE_TRIES = 1000;

export function createWorktree(repoDir, baseRef, date) {
  const name = path.basename(path.resolve(repoDir));
  const root = path.join(autocleanHome(), 'worktrees');
  fs.mkdirSync(root, { recursive: true });
  // Forget registrations whose folder was deleted by hand, so they can't block a new worktree.
  git(repoDir, 'worktree', 'prune');
  for (let n = 1; n <= MAX_WORKTREE_TRIES; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const branch = `autoclean/${date}${suffix}`;
    const wtPath = path.join(root, `${name}-${date}${suffix}`);
    if (refExists(repoDir, `refs/heads/${branch}`) || fs.existsSync(wtPath)) continue;
    git(repoDir, 'worktree', 'add', '--no-track', '-b', branch, wtPath, baseRef);
    return { path: wtPath, branch };
  }
  throw new GitError('git worktree add', `no free branch name for autoclean/${date}`, null);
}

export function removeWorktree(repoDir, wtPath, { deleteBranch = null } = {}) {
  // A folder that is already gone makes remove fail. Prune then clears its registration.
  run(repoDir, ['worktree', 'remove', '--force', wtPath]);
  git(repoDir, 'worktree', 'prune');
  if (deleteBranch && refExists(repoDir, `refs/heads/${deleteBranch}`)) git(repoDir, 'branch', '-D', deleteBranch);
}

export function trackedFiles(dir) {
  return new Set(splitZ(runChecked(dir, ['ls-files', '-z'])));
}

export function blobHash(dir, file, ref = 'HEAD') {
  const res = run(dir, ['rev-parse', '--verify', '--quiet', `${ref}:${file}`]);
  if (res.status !== 0) return null;
  const hash = res.stdout.trim();
  // A directory resolves to a tree, which is not a file version.
  return run(dir, ['cat-file', '-t', hash]).stdout.trim() === 'blob' ? hash : null;
}

export function head(dir) {
  return git(dir, 'rev-parse', 'HEAD');
}

export function stageAll(dir) {
  git(dir, 'add', '-A');
}

// Tracked changes and deletions only. New files stay out, so artifacts a check run leaves behind
// in a repo with a weak .gitignore are never committed.
export function stageTracked(dir) {
  git(dir, 'add', '-u');
}

export function resetHard(dir, ref) {
  git(dir, 'reset', '--hard', ref);
}

export function stagedFiles(dir) {
  return splitZ(runChecked(dir, ['diff', '--cached', '--name-only', '--no-renames', '-z']));
}

export function unstagedPaths(dir) {
  const changed = splitZ(runChecked(dir, ['diff', '--name-only', '--no-renames', '-z']));
  const untracked = splitZ(runChecked(dir, ['ls-files', '--others', '--exclude-standard', '-z']));
  return [...new Set([...changed, ...untracked])].sort();
}

function removeEmptyParents(root, file) {
  let parent = path.dirname(file);
  while (parent !== root && parent.startsWith(root + path.sep)) {
    try {
      fs.rmdirSync(parent);
    } catch {
      return;
    }
    parent = path.dirname(parent);
  }
}

export function restoreFromIndex(dir, paths) {
  const root = path.resolve(dir);
  const tracked = trackedFiles(dir);
  const restore = [];
  for (const p of paths) {
    const full = path.resolve(root, p);
    if (!full.startsWith(root + path.sep)) throw new Error(`Refusing to touch a path outside ${root}: ${p}`);
    if (tracked.has(p)) {
      restore.push(p);
    } else {
      fs.rmSync(full, { recursive: true, force: true });
      removeEmptyParents(root, full);
    }
  }
  if (restore.length > 0) runChecked(dir, ['checkout-index', '-f', '-z', '--stdin'], { input: `${restore.join('\0')}\0` });
}

// Lets hooks run. A refused commit is a result, not an error.
export function commit(dir, subject, body) {
  const args = ['commit', '-m', subject];
  if (body) args.push('-m', body);
  const res = run(dir, args);
  const output = `${res.stdout}${res.stderr}`.trim();
  if (res.status !== 0) return { ok: false, output };
  return { ok: true, sha: head(dir), output };
}

// Puts the branch back on baseRef and replays the listed commits one at a time. A pick that
// conflicts or comes out empty is cleaned up and skipped. Returns { picked, dropped } in input
// order. Nothing is left in progress and the tree is clean.
export function rebuild(dir, baseRef, shas) {
  resetHard(dir, baseRef);
  const picked = [];
  const dropped = [];
  for (const sha of shas) {
    const good = head(dir);
    if (run(dir, ['cherry-pick', sha]).status === 0) {
      picked.push(sha);
      continue;
    }
    run(dir, ['cherry-pick', '--abort']);
    run(dir, ['cherry-pick', '--quit']);
    resetHard(dir, good);
    dropped.push(sha);
  }
  return { picked, dropped };
}

export function showCommit(dir, sha) {
  return git(dir, 'show', '--no-color', sha);
}
