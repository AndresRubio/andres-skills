// Fix mode's merge of the base branch into the pull request's branch. Git only.
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { git } from './git.mjs';

const OUTSIDE_PIPELINE = ['--', '.', ':(exclude)docs/pipeline'];

const topLevel = (cwd) => git(cwd, ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
const headSha = (root) => git(root, ['rev-parse', 'HEAD']).trim();

// For the git commands that answer yes or no with exit code 0 or 1.
function succeeds(root, args) {
  try {
    git(root, args);
    return true;
  } catch (err) {
    if (err.status === 1) return false;
    throw err;
  }
}

const mergeIsOpen = (root) => succeeds(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);

// The files that conflicted, whether they are still unmerged or were staged since: staging one moves
// it from the first list to the second. Both print "<mode> <sha> <stage>\t<path>", a line per stage.
function conflictedFiles(root) {
  const entries = ['--unmerged', '--resolve-undo'].flatMap((list) => git(root, ['ls-files', '-z', list]).split('\0').filter(Boolean));
  return [...new Set(entries.map((entry) => entry.slice(entry.indexOf('\t') + 1)))].sort();
}

// Git's marker lines. They are 7 characters long, and longer where both sides renamed the file or an
// attribute says so. The ======= between the sides is left out: Markdown underlines headings with it.
const MARKER = /^(<{7,}|\|{7,}|>{7,}) /;

// A deleted file, a symlink and a submodule can conflict too, and none of them holds markers.
function hasMarkers(root, file) {
  const at = path.join(root, file);
  const isFile = lstatSync(at, { throwIfNoEntry: false })?.isFile() ?? false;
  return isFile && readFileSync(at, 'utf8').split('\n').some((line) => MARKER.test(line));
}

// Commits what the run changed so far, then starts the merge and leaves it open. The commit comes
// first because aborting a merge also resets every staged file, and so that every later change
// belongs to the merge. The merge stays open even without a conflict, so that the checks run before
// it is committed. docs/pipeline is left alone: fix mode commits it at the end, and a merge touches
// it only if the base changed the same file.
// unmarked: the conflicts with no markers in the file, such as one side deleting it or a binary file.
export function startMerge(cwd, { base, messageFile }) {
  const root = topLevel(cwd);
  if (mergeIsOpen(root)) throw new Error('a merge is already open: end it with fix-merge-commit or fix-merge-abort');
  git(root, ['add', '-A', ...OUTSIDE_PIPELINE]);
  let committed = null;
  if (!succeeds(root, ['diff', '--cached', '--quiet'])) {
    git(root, ['commit', '-F', messageFile]);
    committed = headSha(root);
  }
  try {
    git(root, ['-c', 'merge.autoStash=false', 'merge', '--no-ff', '--no-commit', base]);
  } catch (err) {
    // A conflict leaves the merge open. Anything else that stops git does not.
    if (!mergeIsOpen(root)) throw err;
  }
  const merging = mergeIsOpen(root);
  const conflicts = merging ? conflictedFiles(root) : [];
  return { committed, merging, conflicts, unmarked: conflicts.filter((file) => !hasMarkers(root, file)) };
}

// Commits the open merge as the checks saw it: the files that conflicted, and every other edit to a
// tracked file. A new file goes in only if it is staged, since the checks can leave output behind.
// untracked: the new files left out.
export function commitMerge(cwd, { messageFile }) {
  const root = topLevel(cwd);
  if (!mergeIsOpen(root)) throw new Error('no merge is open: start one with fix-merge');
  const resolved = conflictedFiles(root);
  const marked = resolved.filter((file) => hasMarkers(root, file));
  if (marked.length) throw new Error(`conflict markers left in ${marked.join(', ')}`);
  // update-index takes each path literally and takes a deleted file too, where git add does neither.
  if (resolved.length) git(root, ['update-index', '--add', '--remove', '--', ...resolved]);
  git(root, ['add', '-u', ...OUTSIDE_PIPELINE]);
  git(root, ['commit', '-F', messageFile]);
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard', ...OUTSIDE_PIPELINE]).split('\0').filter(Boolean);
  return { merge: headSha(root), resolved, untracked };
}

// Ends the open merge without a commit and drops the edits made during it. Git refuses to abort when
// a staged file was edited again, and it stages every file it merges, so those edits are staged first.
export function abortMerge(cwd) {
  const root = topLevel(cwd);
  const aborted = mergeIsOpen(root);
  if (aborted) {
    git(root, ['add', '-u', ...OUTSIDE_PIPELINE]);
    git(root, ['merge', '--abort']);
  }
  return { aborted, head: headSha(root) };
}
