// Plain words for the codes the driver records, so the pull request and the summary never show
// a reader a status or an outcome code.

export function joinList(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

const REVIEWER_NAMES = {
  'only-deletes': 'the reviewer checking that it only deletes',
  'behaviour-unchanged': 'the reviewer checking that behaviour stays the same',
  'stays-on-list': 'the reviewer checking that it stays on its own item',
  'no-leftovers': 'the reviewer checking that it leaves nothing behind',
};

export const reviewerName = (role) => REVIEWER_NAMES[role] ?? `the ${role} reviewer`;

const OUTCOME_WORDS = {
  skipped: 'Left in place by the cleaner',
  'failed-agent': 'An agent step went wrong',
  'failed-check': "The repo's check failed",
  'failed-static': 'The second finder run disagreed',
  'failed-hook': 'A commit hook refused it',
  'failed-review': 'Failed review',
  rejected: 'Its pull request was closed without merging',
  dropped: 'Left out for now, and tried again next run',
};

// One candidate that did not make it, as a list item without the leading "- ".
export function outcomeLine({ candidate, outcome, reason }) {
  const words = OUTCOME_WORDS[outcome] ?? outcome;
  return `\`${candidate.name}\` in \`${candidate.file}\`. ${words}${reason ? `: ${reason}` : '.'}`;
}

const STATUS_WORDS = {
  pr: 'Opened a pull request.',
  branch: 'Kept the removals on a local branch, since the repo has no remote.',
  nothing: 'Found nothing new to remove.',
  'skipped-open-pr': 'Skipped: an autoclean pull request is still open here, so this run made nothing new.',
  'skipped-open-branch':
    'Skipped: an autoclean branch from an earlier run is not merged yet, so this run made nothing new. Merge it or delete it to let the next run go ahead.',
  'skipped-running': 'Skipped: another autoclean run is working on this repo.',
  'base-failing': "Stopped before changing anything, because the repo's check fails on the base branch.",
  abandoned: 'Gave up without a pull request.',
  stopped: 'Stopped by a signal before it finished. Nothing was pushed.',
  error: 'Failed with an error.',
};

export const statusLine = (status) => STATUS_WORDS[status] ?? `Ended with status ${status}.`;
