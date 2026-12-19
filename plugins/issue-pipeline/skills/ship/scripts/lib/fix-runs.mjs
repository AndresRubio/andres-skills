import { isPipelineComment } from './lock.mjs';
import { hasNewTrustedReply } from './eligibility.mjs';

// Fix mode's own count (docs/superpowers/specs/2026-12-18-review-round-cap-amendment.md). A fix run
// opens with a lock comment on the linked issue whose text starts with these words (stages/fix.md
// step 6), whatever started it: a review verdict, red CI or a conflict.
const FIX_LOCK = 'Fix run started';

const textAfterMarker = (body) => body.slice(body.indexOf('\n') + 1).trimStart();

export function fixRunsStarted(issue) {
  return issue.comments
    .filter((c) => isPipelineComment(c) && c.marker.kind === 'lock' && textAfterMarker(c.body).startsWith(FIX_LOCK))
    .length;
}

// Whether one more fix run may start on this issue's pull request. `max` is the config's
// maxFixRounds. A reply from the owner that no run has answered yet starts a run past the count:
// the count stops the pipeline's own loop, and the owner's decision is what ends it.
export function fixRunBudget(issue, { max }) {
  const started = fixRunsStarted(issue);
  const ownerAsked = hasNewTrustedReply(issue);
  return { started, max, ownerAsked, allowed: started < max || ownerAsked };
}
