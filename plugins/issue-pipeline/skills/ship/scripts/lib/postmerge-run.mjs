// The GitHub side of post-merge review: which merges to dispatch, and what the workflow's first and
// last steps ask. postmerge.mjs holds the rules.
import { ghJson, ghText, fetchPrComments, MERGED_PR_FIELDS } from './github.mjs';
import { MAX_TRIES, inWindow, notReviewable, postmergeComments, postmergeState } from './postmerge.mjs';

export const MISSING_REASON = 'the review session ended without a result';

const errorText = (err) => String(err?.stderr || err?.message || err).trim();

export function realPostmergeDeps(repo) {
  return {
    // Newest first by creation, without --search: the search index lags, and the pass that a merge
    // triggers runs seconds after it.
    listMerged: () => ghJson(['pr', 'list', '--repo', repo, '--state', 'merged', '--limit', '500', '--json', MERGED_PR_FIELDS]),
    comments: (n) => fetchPrComments(repo, n),
    dispatch: (n) => ghText(['workflow', 'run', 'pipeline-postmerge.yml', '--repo', repo, '-f', `pr=${n}`]),
  };
}

// One pull request that cannot be read or dispatched is an error entry, and the rest go on. The next
// scheduled pass tries it again, as long as the merge is inside the window.
export function runPostmergeDispatch({ config, now = new Date(), dryRun = false }, deps) {
  const result = { dispatched: [], settled: [], errors: [] };
  if (config.enabled === false || config.postMergeReview !== true) return { ...result, disabled: true };
  const merged = deps.listMerged()
    .filter((pr) => notReviewable(pr) === null && inWindow(pr, now))
    .sort((a, b) => a.number - b.number);
  for (const pr of merged) {
    try {
      if (postmergeState(deps.comments(pr.number), pr.mergeCommit.oid).settled) {
        result.settled.push(pr.number);
        continue;
      }
      if (!dryRun) deps.dispatch(pr.number);
      result.dispatched.push({ pr: pr.number, done: `${dryRun ? 'would dispatch' : 'dispatched'} pipeline-postmerge` });
    } catch (err) {
      result.errors.push({ pr: pr.number, error: errorText(err) });
    }
  }
  return result;
}

// Whether a dispatched run has anything to review. The dispatch's rule without the window, so that the
// owner can start an older merge by hand.
export function postmergeStatus({ pr, comments }) {
  const why = notReviewable(pr);
  if (why) return { review: false, reason: why };
  const state = postmergeState(comments, pr.mergeCommit.oid);
  if (state.review) return { review: false, reason: 'already reviewed after the merge' };
  if (state.dropped) return { review: false, reason: `dropped after ${MAX_TRIES} failed tries` };
  return { review: true, reason: null };
}

// Whether the attempt that began at `since` left its merge without a comment. An earlier try's comment
// does not stand in for this one's: uncounted, a retry that crashes would be dispatched again and again.
export function leftNoComment({ pr, comments, since }) {
  if (!postmergeStatus({ pr, comments }).review) return false;
  return !postmergeComments(comments, pr.mergeCommit.oid).some((c) => Date.parse(c.createdAt) >= Date.parse(since));
}
