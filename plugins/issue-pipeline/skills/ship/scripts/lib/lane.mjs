import { TRUSTED, issueTrusted } from './lock.mjs';
import { parseMarker } from './marker.mjs';
import { isPipelineBranch } from './naming.mjs';

const no = (reason) => ({ run: false, reason });
const yes = (prompt, key) => ({ run: true, prompt, key, concurrency: `ship-${key}` });
const isNumber = (raw) => typeof raw === 'string' && /^[1-9]\d*$/.test(raw);
const names = (labels) => (labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
// parent is the split parent of a bot-written issue, fetched by the caller from the API and never from the payload.
const authorTrusted = (issue, parent) => issueTrusted({ number: issue.number, author: issue.user?.login ?? null, authorAssociation: issue.author_association, parent });
const blocked = (issue) => issue.issue_dependencies_summary?.blocked_by > 0;
const pipelinePrFor = (n, openPrs) => openPrs.find((p) => !p.isCrossRepository && (p.headRefName === `pipeline/${n}` || p.headRefName.startsWith(`pipeline/${n}-`)));

export function laneTarget({ name, payload }, { openPrs = [], parent = null } = {}) {
  if (name === 'issues' && payload.action === 'labeled') {
    const { issue, label, sender } = payload;
    if (!['pipeline', 'pipeline-go'].includes(label?.name)) return no(`label ${label?.name} is not an intake label`);
    if (issue.pull_request) return no('pull requests are not issues');
    if (issue.state !== 'open') return no('issue is not open');
    if (names(issue.labels).includes('needs-local')) return no('needs-local issues run only on the local lane');
    if (!authorTrusted(issue, parent)) return no('issue author is not trusted');
    if (blocked(issue)) return no('issue is blocked by an open issue');
    if (!sender?.login) return no('no label sender');
    // GitHub sends no author_association for the sender. In a solo repo the trusted labellers are
    // the issue's (trusted) author and the repository owner.
    if (sender?.login !== issue.user?.login && sender?.login !== payload.repository?.owner?.login) {
      return no('label sender is not the issue author or the repo owner');
    }
    return yes(`/issue-pipeline:ship #${issue.number} --mode auto`, String(issue.number));
  }
  if (name === 'issue_comment' && payload.action === 'created') {
    const { issue, comment } = payload;
    if (issue.pull_request) return no('comment is on a pull request');
    if (issue.state !== 'open') return no('issue is not open');
    if (names(issue.labels).includes('needs-local')) return no('needs-local issues run only on the local lane');
    if (!names(issue.labels).includes('needs-decision')) return no('issue is not waiting for a decision');
    if (!TRUSTED.has(comment.author_association)) return no('commenter is not trusted');
    if (!authorTrusted(issue, parent)) return no('issue author is not trusted');
    if (blocked(issue)) return no('issue is blocked by an open issue');
    if (parseMarker(comment.body)) return no('pipeline comment');
    const pr = pipelinePrFor(issue.number, openPrs);
    if (pr && names(pr.labels).includes('needs-local')) return no('needs-local PRs are fixed only by the local runner');
    return pr
      ? yes(`/issue-pipeline:ship ${pr.number} --mode auto --fix`, String(issue.number))
      : yes(`/issue-pipeline:ship #${issue.number} --mode auto`, String(issue.number));
  }
  // pipeline-ready dispatches pipeline-ship: its sweep with an issue number, its gate with the number
  // of a pull request that needs a fix run. GitHub sends an input left out as an empty string. Only
  // users with write access, or the workflow token, can dispatch; stage 0 still checks the issue's
  // eligibility, and the pull request is looked up among the repository's open ones here, because
  // the fix session runs its code.
  if (name === 'workflow_dispatch') {
    const issue = payload.inputs?.issue || null;
    const number = payload.inputs?.pr || null;
    if ((issue === null) === (number === null)) return no('workflow_dispatch needs an issue or a pull request number, and only one of them');
    if (!isNumber(issue ?? number)) return no('workflow_dispatch needs a positive number');
    if (issue !== null) return yes(`/issue-pipeline:ship #${issue} --mode auto`, issue);
    const pr = openPrs.find((p) => p.number === Number(number));
    if (!pr) return no(`${number} is not an open pull request`);
    if (pr.isCrossRepository !== false) return no('pull request is from a fork');
    if (!isPipelineBranch(pr.headRefName)) return no('not a pipeline branch');
    if (names(pr.labels).includes('needs-local')) return no('needs-local PRs are fixed only by the local runner');
    return yes(`/issue-pipeline:ship ${pr.number} --mode auto --fix`, `PR-${pr.number}`);
  }
  return no(`event ${name}/${payload.action ?? ''} is not routed`);
}
