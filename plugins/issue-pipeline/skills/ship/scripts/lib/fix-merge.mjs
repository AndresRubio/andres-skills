// Fix mode's merge of the base branch into the pull request's branch. Git only.
import { existsSync, lstatSync, readFileSync } from 'node:fs';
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

const paths = (list) => list.split('\0').filter(Boolean);

// The conflicts in one of the index's two lists, which print "<mode> <sha> <stage>\t<path>", a line per stage.
const conflictEntries = (root, list) => paths(git(root, ['ls-files', '-z', list]))
  .map((entry) => ({ mode: entry.slice(0, entry.indexOf(' ')), file: entry.slice(entry.indexOf('\t') + 1) }));

// The files that conflicted, whether they are still unmerged or were staged since: staging one moves
// it from the first list to the second.
function conflictedFiles(root) {
  const entries = ['--unmerged', '--resolve-undo'].flatMap((list) => conflictEntries(root, list));
  return [...new Set(entries.map(({ file }) => file))].sort();
}

// The submodules still in conflict that are only an empty folder here. Git reads the commit to stage
// from a submodule's own checkout, so for these somebody has to name it.
function absentSubmodules(root) {
  const links = conflictEntries(root, '--unmerged').filter(({ mode }) => mode === '160000').map(({ file }) => file);
  return [...new Set(links)].filter((file) => existsSync(path.join(root, file)) && !existsSync(path.join(root, file, '.git')));
}

// How many characters git's marker lines have in this file: 7, or what its attribute says. They are
// longer where both sides renamed the file, so this is the least.
function markerSize(root, file) {
  const [, , value] = git(root, ['check-attr', '-z', 'conflict-marker-size', '--', file]).split('\0');
  const size = Number.parseInt(value, 10);
  return size > 0 ? size : 7;
}

function isRegularFile(at) {
  try {
    return lstatSync(at).isFile();
  } catch (err) {
    // ENOTDIR: a folder on the way to the file is now a file itself.
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
    throw err;
  }
}

// A deleted file, a symlink and a submodule can conflict too, and none of them holds markers. The
// ======= between the sides is left out: Markdown underlines headings with it.
function hasMarkers(root, file) {
  const at = path.join(root, file);
  if (!isRegularFile(at)) return false;
  const size = markerSize(root, file);
  const marker = new RegExp(`^(<{${size},}|\\|{${size},}|>{${size},}) `);
  return readFileSync(at, 'utf8').split('\n').some((line) => marker.test(line));
}

// Commits what the run changed so far, then starts the merge and leaves it open. The commit comes
// first because aborting a merge also resets every staged file, and so that every later change
// belongs to the merge. The merge stays open even without a conflict, so that the checks run before
// it is committed. docs/pipeline is left alone: fix mode commits it at the end, and a merge touches
// it only if the base changed the same file.
// added: the new files in that commit, which can hold output that a test run left behind.
// unmarked: the conflicts with no markers in the file, such as one side deleting it or a binary file.
export function startMerge(cwd, { base, messageFile }) {
  const root = topLevel(cwd);
  if (mergeIsOpen(root)) throw new Error('a merge is already open: end it with fix-merge-commit or fix-merge-abort');
  git(root, ['add', '-A', ...OUTSIDE_PIPELINE]);
  const added = paths(git(root, ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=A', '-z']));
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
  return { committed, added, merging, conflicts, unmarked: conflicts.filter((file) => !hasMarkers(root, file)) };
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
  const absent = absentSubmodules(root);
  if (absent.length) throw new Error(absent.map((file) => `${file} is a submodule that is not checked out: choose its commit with git update-index --cacheinfo 160000,<commit>,${file}`).join('; '));
  // update-index takes each path literally and takes a deleted file too, where git add does neither.
  if (resolved.length) git(root, ['update-index', '--add', '--remove', '--', ...resolved]);
  git(root, ['add', '-u', ...OUTSIDE_PIPELINE]);
  git(root, ['commit', '-F', messageFile]);
  const untracked = paths(git(root, ['ls-files', '-z', '--others', '--exclude-standard', ...OUTSIDE_PIPELINE]));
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
