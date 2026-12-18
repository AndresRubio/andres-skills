import { git, head, currentBranchRef, statusLines } from './git.mjs';

// The agents work in a worktree, which shares refs and local config with the owner's repo, and
// they have Bash. A snapshot of the owner's repo before an agent call and a compare right after
// it catch a call that changed something the driver never looks at.

function refs(repoDir, skip) {
  const lines = git(repoDir, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(Boolean);
  return new Map(
    lines
      .map((line) => {
        const at = line.lastIndexOf(' ');
        return [line.slice(0, at), line.slice(at + 1)];
      })
      .filter(([name]) => !skip.includes(name)),
  );
}

// What the owner's checkout has checked out: the branch (or "detached") and the commit. A switch to
// another branch with a clean tree changes neither the refs nor the status.
function checkedOut(repoDir) {
  return `${currentBranchRef(repoDir) ?? 'detached'} at ${head(repoDir)}`;
}

function localConfig(repoDir) {
  return git(repoDir, 'config', '--local', '--list').split('\n').filter(Boolean).sort();
}

function status(repoDir) {
  return statusLines(repoDir).split('\0').filter(Boolean).sort();
}

// Records the owner's refs, what its checkout has checked out, its local git config and the
// status of the checkout. The refs named in skipRefs are left out: the worktree's own branch moves
// with every commit the driver makes, and the driver checks HEAD itself.
export function snapshot(repoDir, { skipRefs = [] } = {}) {
  return { skipRefs, refs: refs(repoDir, skipRefs), checkedOut: checkedOut(repoDir), config: localConfig(repoDir), status: status(repoDir) };
}

const added = (now, before) => now.filter((x) => !before.includes(x));
const short = (sha) => sha.slice(0, 7);
const MAX_LISTED = 10;

// The first few items, and how many more there are.
function list(items) {
  if (items.length <= MAX_LISTED) return items.join(', ');
  return `${items.slice(0, MAX_LISTED).join(', ')} and ${items.length - MAX_LISTED} more`;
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
  if (now.checkedOut !== before.checkedOut) parts.push(`the checkout went from ${before.checkedOut} to ${now.checkedOut}`);
  const configAdded = added(now.config, before.config);
  const configRemoved = added(before.config, now.config);
  if (configAdded.length > 0) parts.push(`the local git config gained ${list(configAdded)}`);
  if (configRemoved.length > 0) parts.push(`the local git config lost ${list(configRemoved)}`);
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
