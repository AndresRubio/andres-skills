import { parseMarker } from './marker.mjs';
import { PIPELINE_BOTS } from './lock.mjs';

export const VERDICTS = Object.freeze(['accepted', 'revision-needed', 'human-decision-needed']);
export const SEVERITIES = Object.freeze(['Critical', 'Important', 'Minor']);
export const FINDING_KINDS = Object.freeze(['unambiguous', 'judgment']);
export const SHA_RE = /^[0-9a-f]{40}$/;
const TAG_OPEN = '<!-- issue-pipeline-verdict ';

// The payload: from the first tag followed by `{` to the `}` that closes the body with ` -->` and
// optional whitespace. Linear (indexOf and endsWith only); the old regex backtracked quadratically.
function tagPayload(body) {
  const text = String(body).trimEnd();
  if (!text.endsWith('} -->')) return null;
  const last = text.length - 5; // index of the closing `}`
  for (let at = text.indexOf(TAG_OPEN); at !== -1; at = text.indexOf(TAG_OPEN, at + 1)) {
    const brace = at + TAG_OPEN.length;
    if (brace > last) return null;
    if (text[brace] === '{') return text.slice(brace, last + 1);
  }
  return null;
}

export function validateFindings(findings) {
  if (!Array.isArray(findings)) throw new Error('findings must be an array');
  findings.forEach((f, i) => {
    const where = `finding ${i + 1}`;
    if (!f || typeof f !== 'object') throw new Error(`${where} must be an object`);
    for (const k of ['file', 'problem', 'impact', 'correction']) {
      if (typeof f[k] !== 'string' || f[k] === '') throw new Error(`${where}: "${k}" must be a non-empty string`);
    }
    if (!(Number.isInteger(f.line) && f.line >= 0)) throw new Error(`${where}: "line" must be an integer >= 0`);
    if (!SEVERITIES.includes(f.severity)) throw new Error(`${where}: "severity" must be one of ${SEVERITIES.join(', ')}`);
    if (!FINDING_KINDS.includes(f.kind)) throw new Error(`${where}: "kind" must be one of ${FINDING_KINDS.join(', ')}`);
    if ('options' in f && !(Array.isArray(f.options) && f.options.every((o) => typeof o === 'string'))) throw new Error(`${where}: "options" must be an array of strings`);
    if ('recommendation' in f && typeof f.recommendation !== 'string') throw new Error(`${where}: "recommendation" must be a string`);
  });
  return findings;
}

export function computeVerdict(findings) {
  validateFindings(findings);
  const blocking = findings.filter((f) => f.severity !== 'Minor');
  if (blocking.some((f) => f.kind === 'judgment')) return 'human-decision-needed';
  if (blocking.length) return 'revision-needed';
  return 'accepted';
}

export function findingSection(f, i) {
  const lines = [
    `### ${i + 1}. [${f.severity} · ${f.kind}] ${f.file}:${f.line}`,
    f.problem,
    '',
    `**Impact:** ${f.impact}`,
    `**Correction:** ${f.correction}`,
  ];
  if (f.options?.length) lines.push(`**Options:** ${f.options.join(', ')}`);
  if (f.recommendation) lines.push(`**Recommendation:** ${f.recommendation}`);
  return lines.join('\n');
}

export function formatVerdictBody({ verdict, head, findings = [], diffRisk = [], model = null, reason = null, marker }) {
  if (!VERDICTS.includes(verdict)) throw new Error(`unknown verdict: ${verdict}`);
  if (!SHA_RE.test(head)) throw new Error('head must be a 40-character SHA');
  if (typeof marker !== 'string' || parseMarker(marker)?.kind !== 'verdict') throw new Error('marker must be a verdict marker line');
  const parts = [marker, '', `**Verdict:** \`${verdict}\` · head \`${head.slice(0, 7)}\``];
  if (model) parts.push(`**Reviewer model:** ${model}`);
  if (reason) parts.push(`**Reason:** ${reason}`);
  parts.push('', '## Findings');
  parts.push(findings.length ? findings.map(findingSection).join('\n\n') : 'No Critical or Important findings.');
  parts.push('', '## Diff risk');
  parts.push(diffRisk.length ? diffRisk.map((h) => `- ${h.rule}: \`${h.file}\` — ${h.detail}`).join('\n') : 'None.');
  const payload = { v: 1, verdict, head, findings, diffRisk, model, reason };
  parts.push('', `<!-- issue-pipeline-verdict ${JSON.stringify(payload)} -->`);
  return parts.join('\n');
}

export function parseVerdictBody(body) {
  const marker = parseMarker(body);
  if (!marker || marker.kind !== 'verdict') return null;
  const json = tagPayload(body);
  if (json === null) return null;
  let payload;
  try { payload = JSON.parse(json); } catch { return null; }
  if (!VERDICTS.includes(payload.verdict) || !SHA_RE.test(payload.head ?? '')) return null;
  try { validateFindings(payload.findings ?? []); } catch { return null; }
  // The verdict is computed, never chosen: without a reason it must be what its findings give;
  // a reason (the review could not finish) always means a human decision.
  if (payload.reason == null) {
    if (computeVerdict(payload.findings ?? []) !== payload.verdict) return null;
  } else if (typeof payload.reason !== 'string' || payload.verdict !== 'human-decision-needed') return null;
  return {
    verdict: payload.verdict, head: payload.head, findings: payload.findings ?? [],
    diffRisk: Array.isArray(payload.diffRisk) ? payload.diffRisk : [], model: payload.model ?? null, reason: payload.reason ?? null,
    at: marker.at, run: marker.run,
  };
}

// Verdicts come from the pipeline's bots, or from the owner (the local lane and the owner's
// PIPELINE_TOKEN post as the owner). Other trusted humans (MEMBER, COLLABORATOR) can't set one.
export function isVerdictAuthor(c) {
  return PIPELINE_BOTS.has(c.author) || c.authorAssociation === 'OWNER';
}

// comments: normalised PR comments (github.fetchPrComments). The newest valid verdict of each head,
// oldest first by the id of that comment. Only a pipeline comment by a verdict author counts.
export function verdictHistory(comments) {
  const newest = new Map();
  for (const c of comments) {
    if (!(c.pipeline && isVerdictAuthor(c) && c.marker?.kind === 'verdict')) continue;
    const parsed = parseVerdictBody(c.body);
    if (parsed && !(newest.get(parsed.head)?.id > c.id)) newest.set(parsed.head, { id: c.id, parsed });
  }
  return [...newest.values()].sort((a, b) => a.id - b.id).map((entry) => entry.parsed);
}

export function latestVerdict(comments, head) {
  return verdictHistory(comments).find((v) => v.head === head) ?? null;
}

// The review rounds of a pull request that asked for a fix: its heads whose newest verdict is
// revision-needed, the current head included (2026-12-18-review-round-cap-amendment.md).
export function revisionRounds(comments) {
  return verdictHistory(comments).filter((v) => v.verdict === 'revision-needed').length;
}
