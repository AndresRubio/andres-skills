import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { git, head, currentBranchRef, statusLines } from './git.mjs';

// The agents work in a worktree, which shares refs, local config and hooks with the owner's repo,
// and they have Bash. A snapshot of the owner's repo before an agent call and a compare right
// after it catch a call that changed something the driver never looks at. It is a check against
// mistakes, such as a git command run in the wrong folder or a hook installer, not a sandbox:
// an agent with Bash can still write outside both repos.

const isRemote = (name) => name.startsWith('refs/remotes/');

function allRefs(repoDir) {
  const lines = git(repoDir, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(Boolean);
  return lines.map((line) => {
    const at = line.lastIndexOf(' ');
    return [line.slice(0, at), line.slice(at + 1)];
  });
}

// Every ref but the remote-tracking ones and those in skip.
const refs = (all, skip) => new Map(all.filter(([name]) => !isRemote(name) && !skip.includes(name)));

// Remote-tracking refs are kept apart. A fetch in the background moves them, and a run never reads
// them after it has pinned its base commit, so a move alone means nothing. A push moves them too,
// and git records "update by push" in the ref's reflog when it does: that is what compare looks
// for. A push that deletes a branch, a push to a URL spelled out instead of a remote's name, and a
// repo with core.logAllRefUpdates turned off leave no reflog entry to read.
const remoteRefs = (all) => new Map(all.filter(([name]) => isRemote(name)));

const lastReflogEntry = (repoDir, name) => git(repoDir, 'reflog', 'show', '--format=%gs', '-n1', name, '--');

// What the owner's checkout has checked out: the branch (or "detached") and the commit. A switch to
// another branch with a clean tree changes neither the refs nor the status.
function checkedOut(repoDir) {
  return `${currentBranchRef(repoDir) ?? 'detached'} at ${head(repoDir)}`;
}

function localConfig(repoDir) {
  return git(repoDir, 'config', '--local', '--list').split('\n').filter(Boolean).sort();
}

// A file's content as a hash: a symlink by its target, a folder or a missing path as a marker.
function contentHash(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return 'missing';
  }
  if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
  if (!stat.isFile()) return 'not-a-file';
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
}

// The folder git runs the owner's hooks from (core.hooksPath, else .git/hooks), and each file in
// it by name and content. A hook installed there would run on the owner's next commit. git never
// runs the .sample files, so they are left out.
function hooks(repoDir) {
  const dir = path.resolve(repoDir, git(repoDir, 'rev-parse', '--git-path', 'hooks'));
  let names;
  try {
    names = fs.readdirSync(dir, { recursive: true });
  } catch {
    names = [];
  }
  const files = names.filter((name) => !name.endsWith('.sample')).sort();
  return { dir, files: new Map(files.map((name) => [name, contentHash(path.join(dir, name))])) };
}

// The status of the owner's checkout. Edits to a file that was already changed before the call
// don't show here; hashing those files would stop a run every time the owner saves a file they are
// working on.
function status(repoDir) {
  return statusLines(repoDir).split('\0').filter(Boolean).sort();
}

// Records the owner's refs, its remote-tracking refs, what its checkout has checked out, its local
// git config, its hooks and the status of the checkout. The refs named in skipRefs are left out:
// the worktree's own branch moves with every commit the driver makes, and the driver checks HEAD
// itself.
export function snapshot(repoDir, { skipRefs = [] } = {}) {
  const all = allRefs(repoDir);
  return {
    skipRefs,
    refs: refs(all, skipRefs),
    remotes: remoteRefs(all),
    checkedOut: checkedOut(repoDir),
    config: localConfig(repoDir),
    hooks: hooks(repoDir),
    status: status(repoDir),
  };
}

const added = (now, before) => now.filter((x) => !before.includes(x));
const short = (sha) => sha.slice(0, 7);
const MAX_LISTED = 10;

// The first few items, and how many more there are.
function list(items) {
  if (items.length <= MAX_LISTED) return items.join(', ');
  return `${items.slice(0, MAX_LISTED).join(', ')} and ${items.length - MAX_LISTED} more`;
}

// The keys whose value differs between two maps, a key missing from one included.
function differing(now, before) {
  return [...new Set([...now.keys(), ...before.keys()])].filter((k) => now.get(k) !== before.get(k)).sort();
}

// Returns a plain sentence naming what changed in the owner's repo since `before`, or null.
export function compare(repoDir, before) {
  const now = snapshot(repoDir, { skipRefs: before.skipRefs });
  const parts = [];
  for (const [name, sha] of now.refs) {
    const was = before.refs.get(name);
    if (was === undefined) parts.push(`${name} was created at ${short(sha)}`);
    else if (was !== sha) parts.push(`${name} moved from ${short(was)} to ${short(sha)}`);
  }
  for (const name of before.refs.keys()) if (!now.refs.has(name)) parts.push(`${name} was deleted`);
  for (const [name, sha] of now.remotes) {
    if (before.remotes.get(name) === sha) continue;
    if (lastReflogEntry(repoDir, name).startsWith('update by push')) parts.push(`a push moved ${name} to ${short(sha)}`);
  }
  if (now.checkedOut !== before.checkedOut) parts.push(`the checkout went from ${before.checkedOut} to ${now.checkedOut}`);
  const configAdded = added(now.config, before.config);
  const configRemoved = added(before.config, now.config);
  if (configAdded.length > 0) parts.push(`the local git config gained ${list(configAdded)}`);
  if (configRemoved.length > 0) parts.push(`the local git config lost ${list(configRemoved)}`);
  if (now.hooks.dir !== before.hooks.dir) {
    parts.push(`git now runs hooks from ${now.hooks.dir} instead of ${before.hooks.dir}`);
  } else {
    const hooksChanged = differing(now.hooks.files, before.hooks.files);
    if (hooksChanged.length > 0) parts.push(`the hooks in ${now.hooks.dir} changed (${list(hooksChanged)})`);
  }
  const statusAdded = added(now.status, before.status);
  const statusRemoved = added(before.status, now.status);
  if (statusAdded.length > 0 || statusRemoved.length > 0) {
    const lines = [...new Set([...statusAdded, ...statusRemoved])].map((l) => l.trim());
    parts.push(`the checkout changed (${list(lines)})`);
  }
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}
