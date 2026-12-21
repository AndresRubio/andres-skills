// Post-merge review (2026-11-19-post-merge-review-amendment.md): the comment, and the rule that says
// when a merge needs no further review. Pure. The dispatch, the workflow's own check and metrics all
// read the rule from here. It informs and blocks nothing.
import { parseMarker } from './marker.mjs';
import { isPipelineBranch } from './naming.mjs';
import { SEVERITIES, SHA_RE, VERDICTS, findingSection, isVerdictAuthor, validateFindings } from './verdict.mjs';
import { cleanLine, hiddenTag, readHiddenTag } from './comment-tag.mjs';

const TAG = 'issue-pipeline-postmerge';
// How long after a merge the dispatch still looks at it. Not a config field.
export const WINDOW_DAYS = 3;
// How many sessions one merge may cost: the first, and one retry after a failure.
export const MAX_TRIES = 2;

const isVerdict = (v) => v === null || VERDICTS.includes(v);

function cleanFinding(f) {
  const clean = { ...f, file: cleanLine(f.file), problem: cleanLine(f.problem), impact: cleanLine(f.impact), correction: cleanLine(f.correction) };
  if (f.options) clean.options = f.options.map(cleanLine);
  if (f.recommendation) clean.recommendation = cleanLine(f.recommendation);
  return clean;
}

// verdict: what latestVerdict gives for the head, or null for none. A body holds the findings (an empty
// list is a review that found nothing) or the reason the review did not finish, never both.
export function formatPostmergeBody({ marker, mergeCommit, head, verdict, findings = [], reason = null, model = null }) {
  if (parseMarker(marker)?.kind !== 'postmerge') throw new Error('marker must be a postmerge marker line');
  if (!SHA_RE.test(mergeCommit)) throw new Error('the merge commit must be a 40-character SHA');
  if (!SHA_RE.test(head)) throw new Error('head must be a 40-character SHA');
  if (!isVerdict(verdict)) throw new Error(`unknown verdict: ${verdict}`);
  validateFindings(findings);
  if (reason !== null && findings.length) throw new Error('a post-merge comment holds findings or a reason, not both');
  const why = reason === null ? null : cleanLine(reason).trim();
  if (why === '') throw new Error('the reason must not be empty');
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]));
  const data = { mergeCommit, head, verdict, counts, reason: why, model: model === null ? null : cleanLine(model) };
  return [
    marker, '',
    `**Post-merge review** of merge commit \`${mergeCommit.slice(0, 7)}\` · head \`${head.slice(0, 7)}\` · verdict at the merge: ${verdict === null ? 'none' : `\`${verdict}\``}`,
    'It informs and blocks nothing.', '',
    ...(why === null
      ? ['## Findings', findings.length ? findings.map(cleanFinding).map(findingSection).join('\n\n') : 'No findings.']
      : [`**Not reviewed:** ${why}`]),
    '', hiddenTag(TAG, data),
  ].join('\n');
}

export function parsePostmergeBody(body) {
  if (parseMarker(body)?.kind !== 'postmerge') return null;
  const data = readHiddenTag(TAG, body);
  if (!data || !SHA_RE.test(data.mergeCommit) || !SHA_RE.test(data.head) || !isVerdict(data.verdict)) return null;
  if (!SEVERITIES.every((s) => Number.isInteger(data.counts?.[s]) && data.counts[s] >= 0)) return null;
  if (data.reason !== null && (typeof data.reason !== 'string' || data.reason === '')) return null;
  return {
    mergeCommit: data.mergeCommit, head: data.head, verdict: data.verdict,
    counts: Object.fromEntries(SEVERITIES.map((s) => [s, data.counts[s]])),
    reason: data.reason, model: data.model ?? null,
  };
}

// The comments about one merge commit, oldest first, from the authors a verdict is accepted from.
export function postmergeComments(comments, mergeCommit) {
  return comments
    .filter((c) => c.pipeline && isVerdictAuthor(c) && c.marker?.kind === 'postmerge')
    .map((c) => ({ id: c.id, createdAt: c.createdAt, parsed: parsePostmergeBody(c.body) }))
    .filter((c) => c.parsed?.mergeCommit === mergeCommit)
    .sort((a, b) => a.id - b.id);
}

// review: the newest comment with findings, or null. A merge is settled once it has one, or once its
// tries are used up; settled without a review is dropped.
export function postmergeState(comments, mergeCommit) {
  const all = postmergeComments(comments, mergeCommit).map((c) => c.parsed);
  const review = all.filter((p) => p.reason === null).at(-1) ?? null;
  const failures = all.filter((p) => p.reason !== null).length;
  const dropped = review === null && failures >= MAX_TRIES;
  return { review, failures, dropped, settled: review !== null || dropped };
}

// Why a pull request gets no post-merge review, or null when it may have one.
export function notReviewable(pr) {
  if (pr.isCrossRepository !== false) return 'comes from a fork';
  if (!isPipelineBranch(pr.headRefName)) return 'not on a pipeline branch';
  if (pr.state !== 'MERGED') return 'not merged';
  if (!SHA_RE.test(pr.mergeCommit?.oid ?? '')) return 'has no merge commit';
  return null;
}

export function inWindow(pr, now) {
  const merged = typeof pr.mergedAt === 'string' ? Date.parse(pr.mergedAt) : Number.NaN;
  return Number.isFinite(merged) && now.getTime() - merged <= WINDOW_DAYS * 86_400_000;
}
