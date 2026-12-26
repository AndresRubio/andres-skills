import { ghJson, ghText, fetchRunJson, fetchPrWithChecks, fetchPrComments, fetchIssue, postPrComment, postIssueComment } from './github.mjs';
import { latestVerdict, revisionRounds } from './verdict.mjs';
import { decideReady, decideFixStart, readyReport, issueNumberFromBody } from './ready.mjs';
import { formatMarker, defaultRun } from './marker.mjs';
import { lockStatus } from './lock.mjs';
import { isSampled } from './score.mjs';
import { keyFromBranch } from './naming.mjs';
import { summaryLine } from './run-record.mjs';

const LOCK_GATED = new Set(['fix', 'update', 'needs-decision']);
// The decisions that a branch behind its base turns into an update. A waiting PR is one of them,
// so that it takes its base in before the review it waits for has been paid for (see decideReady).
const TAKES_BASE = new Set(['ready', 'already-ready', 'wait']);

// checksToken is the token the pull request read (the one that needs the checks) runs with; unset keeps gh's own.
export function realDeps(repo, { checksToken } = {}) {
  return {
    listPrs: () => ghJson(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '500', '--json', 'number,headRefName,isCrossRepository,isDraft']),
    fetchPr: (r, n) => fetchPrWithChecks(r, n, checksToken ? (args) => ghJson(args, { token: checksToken }) : ghJson),
    fetchPrComments: (r, n) => fetchPrComments(r, n),
    fetchIssue: (r, n) => fetchIssue(r, n),
    // BEHIND in mergeStateStatus may only be reported when branch protection requires up-to-date
    // branches, so "behind" is read from the compare API. Verify on the first sandbox run.
    compare: (r, base, head) => ghJson(['api', `repos/${r}/compare/${base}...${head}`, '--jq', '{behind_by}']),
    changedFiles: (r, n) => ghJson(['api', '--paginate', '--slurp', `repos/${r}/pulls/${n}/files`]).flat().map((f) => f.filename),
    addLabel: (kind, n, label) => ghText([kind, 'edit', String(n), '--repo', repo, '--add-label', label]),
    removeLabel: (kind, n, label) => ghText([kind, 'edit', String(n), '--repo', repo, '--remove-label', label]),
    updateBranch: (n) => ghText(['api', '-X', 'PUT', `repos/${repo}/pulls/${n}/update-branch`]),
    // Not left to the pipeline-fix label. GitHub starts no pull_request workflow while the branch
    // conflicts with its base, and otherwise takes the workflow file from a merge commit that can be old.
    dispatchFix: (n) => ghText(['workflow', 'run', 'pipeline-ship.yml', '--repo', repo, '-f', `pr=${n}`]),
    dispatchScore: (n) => ghText(['workflow', 'run', 'pipeline-score.yml', '--repo', repo, '-f', `pr=${n}`]),
    // run.json at the head SHA. Missing or unreadable is null: the report then has no run line (spec §9).
    runJson: (r, sha, key) => fetchRunJson(r, sha, key),
    comment: (kind, n, body) => (kind === 'pr' ? postPrComment(repo, n, body) : postIssueComment(repo, n, body)),
  };
}

function findingBlock(f, i) {
  const lines = [`### ${i + 1}. ${f.file}:${f.line} — ${f.problem}`, `**Impact:** ${f.impact}`, `**Correction:** ${f.correction}`];
  if (f.options?.length) lines.push(`**Options:** ${f.options.join(', ')}`);
  if (f.recommendation) lines.push(`**Recommendation:** ${f.recommendation}`);
  return lines.join('\n');
}

// What the comment says first and last, by why the owner is asked. cap is null for a human decision,
// { rounds, max } when the review loop went over maxFixRounds (decideReady), and { runs, max } when
// the pull request has had that many fix runs (decideFixStart).
function blockedFrame({ pr, cap }) {
  const sha7 = pr.headRefOid.slice(0, 7);
  if (cap === null) {
    return {
      headline: `Review verdict on PR #${pr.number}: human decision needed at head \`${sha7}\`.`,
      ask: `Reply here with your decision; a fix run on PR #${pr.number} then applies it. Nothing is changed until you do.`,
    };
  }
  const reply = `Reply here with what the fix run should do; a fix run on PR #${pr.number} then applies it.`;
  if ('runs' in cap) {
    return {
      headline: `No fix run starts on PR #${pr.number} at head \`${sha7}\` until you say so: ${cap.runs} have started and \`maxFixRounds\` is ${cap.max}.`,
      ask: `${reply} To end this without a fix, merge or close the pull request yourself. Nothing is changed until you reply.`,
    };
  }
  return {
    headline: `Review verdict on PR #${pr.number}: revision needed again at head \`${sha7}\`. The review has asked for a revision on ${cap.rounds} heads of this pull request and \`maxFixRounds\` is ${cap.max}, so no fix run starts until you say so.`,
    // The reviewer does not read the owner's reply, so the comment says what leaving a finding leads to.
    ask: `${reply} A finding left as it is comes up again in the next review, so to end the loop without a fix, merge or close the pull request yourself. Nothing is changed until you reply.`,
  };
}

export function blockedBody({ pr, findings, reason, cap = null, marker }) {
  const { headline, ask } = blockedFrame({ pr, cap });
  const parts = [marker, '', headline, ''];
  if (findings.length) parts.push(findings.map(findingBlock).join('\n\n'), '');
  else parts.push(`Reason: ${reason}.`, '');
  parts.push(ask);
  return parts.join('\n');
}

export function alreadyMarkedForHead(comments, kind, sha7) {
  return comments.some((c) => c.pipeline && c.marker?.kind === kind && c.body.includes(`head \`${sha7}\``));
}

export async function runReady({ repo, config, now = new Date(), dryRun = false, run = defaultRun() }, deps = realDeps(repo)) {
  if (config.enabled === false) return { actions: [], disabled: true };
  const prs = deps.listPrs()
    .filter((p) => !p.isDraft && !p.isCrossRepository && p.headRefName.startsWith('pipeline/'))
    .sort((a, b) => a.number - b.number);
  const actions = [];
  for (const listed of prs) {
    const done = [];
    // A step is listed once it has run, so a step that throws is not reported as done.
    const act = (label, fn) => {
      if (!dryRun) fn();
      done.push(dryRun ? `would ${label}` : label);
    };
    try {
      const pr = deps.fetchPr(repo, listed.number);
      const prComments = deps.fetchPrComments(repo, pr.number);
      const sha7 = pr.headRefOid.slice(0, 7);
      const verdict = latestVerdict(prComments, pr.headRefOid);
      let decision = decideReady({ pr, config, verdict, revisionRounds: revisionRounds(prComments) });
      if (decision.action === 'skip') continue;
      // A PR is ready only when it holds every commit of its base. update-branch refuses a branch
      // that conflicts, so only a branch GitHub calls mergeable is compared; a ready one always is.
      if (TAKES_BASE.has(decision.action) && pr.mergeable === 'MERGEABLE') {
        const { behind_by: behindBy } = deps.compare(repo, pr.baseRefName, pr.headRefOid);
        if (behindBy > 0) decision = { action: 'update', reason: 'behind base', ...(pr.labels.includes('ready') ? { removeReady: true } : {}) };
      }
      const issueNumber = issueNumberFromBody(pr.body);
      let issue;
      const linkedIssue = () => (issue ??= deps.fetchIssue(repo, issueNumber));
      // A run holding the issue's lock (a fix run, or the ship run still reporting) owns the branch:
      // asking for another fix, updating the branch or posting a decision now would race it. A lock
      // older than lockTtlHours is stale and no longer holds anything back. No write at all here.
      if (LOCK_GATED.has(decision.action) && issueNumber !== null) {
        const lock = lockStatus(linkedIssue(), { ttlHours: config.lockTtlHours, now });
        if (lock.locked && !lock.stale) {
          actions.push({ pr: pr.number, action: 'wait', reason: `fix run in progress (pipeline-working on issue ${issueNumber})`, done });
          continue;
        }
      }
      if (decision.action === 'fix' && issueNumber !== null) decision = decideFixStart({ decision, pr, issue: linkedIssue(), verdict, config });
      if (decision.removeReady) act('remove label ready', () => deps.removeLabel('pr', pr.number, 'ready'));
      if (decision.action === 'fix') {
        // The label says that a fix was asked for, and the fix run takes it off once it has started. It
        // goes on first: a run without it would be paid for again on every pass.
        if (!pr.labels.includes('pipeline-fix')) {
          act('add label pipeline-fix', () => deps.addLabel('pr', pr.number, 'pipeline-fix'));
          if (!pr.labels.includes('needs-local')) {
            try {
              act('dispatch fix run', () => deps.dispatchFix(pr.number));
            } catch (err) {
              act('remove label pipeline-fix', () => deps.removeLabel('pr', pr.number, 'pipeline-fix'));
              throw err;
            }
          }
        }
      } else if (decision.action === 'update') {
        act('update branch', () => deps.updateBranch(pr.number));
      } else if (decision.action === 'needs-decision') {
        const marker = formatMarker('blocked', { now, run });
        const body = blockedBody({ pr, findings: decision.findings ?? [], reason: decision.reason, cap: decision.cap ?? null, marker });
        if (issueNumber === null) {
          if (!alreadyMarkedForHead(prComments, 'blocked', sha7)) act(`comment on PR ${pr.number}`, () => deps.comment('pr', pr.number, body));
        } else {
          const issue = linkedIssue();
          if (!alreadyMarkedForHead(issue.comments, 'blocked', sha7)) act(`comment on issue ${issueNumber}`, () => deps.comment('issue', issueNumber, body));
          if (!issue.labels.includes('needs-decision')) act('add label needs-decision', () => deps.addLabel('issue', issueNumber, 'needs-decision'));
        }
      } else if (decision.action === 'ready') {
        const changedFiles = deps.changedFiles(repo, pr.number);
        const marker = formatMarker('ready', { now, run });
        let runSummary = null;
        try {
          const data = deps.runJson ? deps.runJson(repo, pr.headRefOid, keyFromBranch(pr.headRefName)) : null;
          runSummary = data ? summaryLine(data) : null;
        } catch {
          runSummary = null;
        }
        const report = readyReport({ pr, config, verdict, changedFiles, marker, runSummary });
        if (!alreadyMarkedForHead(prComments, 'ready', sha7)) act(`comment on PR ${pr.number}`, () => deps.comment('pr', pr.number, report));
        if (issueNumber !== null) act(`comment on issue ${issueNumber}`, () => deps.comment('issue', issueNumber, report));
        act('add label ready', () => deps.addLabel('pr', pr.number, 'ready'));
        // Sampled scoring (spec §7.5) runs in pipeline-score.yml: pipeline-ready has no AI and no OAuth token.
        if (isSampled(issueNumber) && deps.dispatchScore) {
          try {
            // Recorded as done only once the dispatch has succeeded (a dry run records "would ...").
            if (dryRun) done.push('would dispatch pipeline-score');
            else { deps.dispatchScore(pr.number); done.push('dispatch pipeline-score'); }
          } catch (err) {
            done.push(`score dispatch failed: ${String(err.stderr || err.message).trim()}`);
          }
        }
        actions.push({ pr: pr.number, action: 'ready', reason: null, done });
        break;
      }
      actions.push({ pr: pr.number, action: decision.action, reason: decision.reason ?? null, done });
    } catch (err) {
      actions.push({ pr: listed.number, action: 'error', reason: err.message, done });
    }
  }
  return { actions };
}
