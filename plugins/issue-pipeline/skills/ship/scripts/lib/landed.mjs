// What a merged pull request added to its base branch, whichever merge button was used. Git only.
import { git } from './git.mjs';

const lines = (text) => text.split('\n').filter(Boolean);
const count = (cwd, range) => Number(git(cwd, ['rev-list', '--count', range]).trim());

// GitHub's rebase gives a commit a new SHA and a new committer and keeps its author, author date and
// message, so those tell which commits on the base came from the pull request.
const identity = (cwd, sha) => git(cwd, ['show', '-s', '--format=%an%x00%ae%x00%at%x00%B', sha]);

function isAncestor(cwd, a, b) {
  try {
    git(cwd, ['merge-base', '--is-ancestor', a, b]);
    return true;
  } catch (err) {
    if (err.status === 1) return false;
    throw err;
  }
}

// The base branch's tip just before the merge.
//   a merge commit   its first parent
//   a squash         its only parent: the squash commit has an author date of its own, so it matches
//                    none of the pull request's commits
//   a rebase         the merge commit is the last of several, so walk back over the ones that match.
//                    The pull request's commit count would be too high: a rebase drops the merges
//                    that pipeline-ready makes when it takes the base in. A pull request stacked on
//                    another one holds that one's commits too, so when the other was rebased just
//                    before it, the range takes in both: too much to review, and nothing missed.
//   unchanged        an up-to-date branch can land with its commits as they were. The head held the base
//                    tip then, and recordedBase, the base commit GitHub keeps on the pull request, is it.
//                    In the other cases that commit is old: it is the tip at the last push to the head.
function baseBefore(cwd, { mergeCommit, head, recordedBase }) {
  // Before the parents are counted: such a head can be a merge itself, the one that took the base in,
  // and its first parent is then the pull request's own commit.
  if (head === mergeCommit && recordedBase !== head && isAncestor(cwd, recordedBase, head)) return recordedBase;
  const parents = git(cwd, ['show', '-s', '--format=%P', mergeCommit]).trim().split(' ').filter(Boolean);
  if (!parents.length) throw new Error('the merge commit has no parent');
  if (head !== mergeCommit && parents.length > 1) return parents[0];
  if (isAncestor(cwd, head, mergeCommit)) {
    throw new Error("the pull request's commits are on the base as they were, and where the base stood before them is not known");
  }
  const commits = lines(git(cwd, ['rev-list', '--no-merges', head, `^${mergeCommit}`])).map((sha) => identity(cwd, sha));
  const own = new Set(commits);
  let at = mergeCommit;
  // The limit counts commits, since two of them can share an identity.
  for (let left = commits.length; left > 0 && own.has(identity(cwd, at)); left -= 1) at = git(cwd, ['rev-parse', `${at}^`]).trim();
  return at === mergeCommit ? parents[0] : at;
}

// forkPoint: the last base commit the head holds. lateCommits: how many base commits arrived after it
// and before the merge, which no review of the head has read together with the change.
export function landedRange(cwd, { mergeCommit, head, recordedBase }) {
  const base = baseBefore(cwd, { mergeCommit, head, recordedBase });
  const forkPoint = git(cwd, ['merge-base', base, head]).trim();
  return { base, mergeCommit, commits: count(cwd, `${base}..${mergeCommit}`), forkPoint, lateCommits: count(cwd, `${forkPoint}..${base}`) };
}
