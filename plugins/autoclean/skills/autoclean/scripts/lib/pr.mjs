import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KIND_ORDER } from './candidates.mjs';
import { git } from './git.mjs';
import { runSync, minutes } from './proc.mjs';
import { joinList, outcomeLine } from './words.mjs';

// Each gh call gets this long. Tests lower it.
export const ghLimits = { timeoutMs: 2 * 60_000 };

const PLURALS = { property: 'properties', class: 'classes' };
const KEYS_COMMENT = /<!-- autoclean-candidates: (.*?) -->/s;

function kindRank(kind) {
  const i = KIND_ORDER.indexOf(kind);
  return i === -1 ? KIND_ORDER.length : i;
}

function phrase(kind, count) {
  if (kind === 'unreachable') return `${count} unreachable code block${count === 1 ? '' : 's'}`;
  const word = count === 1 ? kind : (PLURALS[kind] ?? `${kind}s`);
  return `${count} unused ${word}`;
}

// The title says what the commits did. An export whose code stayed in its file only lost its
// `export` keyword, so it is counted apart from the items that were deleted.
export function prTitle(kept) {
  const counts = new Map();
  let unexported = 0;
  for (const { candidate, change } of kept) {
    if (change === 'unexported') unexported += 1;
    else counts.set(candidate.kind, (counts.get(candidate.kind) ?? 0) + 1);
  }
  const groups = [...counts].sort((a, b) => b[1] - a[1] || kindRank(a[0]) - kindRank(b[0]));
  const removed = groups.length > 0 ? `Remove ${joinList(groups.map(([kind, n]) => phrase(kind, n)))}` : '';
  if (unexported === 0) return removed;
  const names = `${unexported} name${unexported === 1 ? '' : 's'}`;
  return removed ? `${removed} and stop exporting ${names}` : `Stop exporting ${names}`;
}

function keysComment(keys) {
  // Escaping < and > keeps a key from ending the HTML comment early. JSON.parse reads them back.
  const json = JSON.stringify(keys).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  return `<!-- autoclean-candidates: ${json} -->`;
}

// What the finder said, as a sentence. knip reports no confidence, so only vulture's is shown.
function finding({ finder, kind, confidence }) {
  const what = kind === 'unreachable' ? 'unreachable code' : `an unused ${kind}`;
  const sure = finder === 'vulture' ? ` at ${confidence}% confidence` : '';
  return `${finder} reported it as ${what}${sure}.`;
}

const item = ({ sha, candidate }) =>
  `- \`${candidate.name}\` in \`${candidate.file}\` line ${candidate.line}, commit ${sha.slice(0, 7)}. ${finding(candidate)}`;

// rebuilt says the branch was rebuilt without the commits that failed review and checked again.
export function prBody({ kept, recorded, rebuilt = false, spentUsd }) {
  const removed = kept.filter((k) => k.change !== 'unexported');
  const unexported = kept.filter((k) => k.change === 'unexported');
  const intro = [
    "autoclean made one commit for each item below. Each one passed this repo's check when autoclean made it, and four reviewers read every commit and passed it.",
  ];
  if (rebuilt) intro.push('The commits that failed review were then left out, and the check passed again on this branch without them.');
  const parts = [intro.join(' ')];
  if (removed.length > 0) parts.push(['Removed:', ...removed.map(item)].join('\n'));
  if (unexported.length > 0) {
    parts.push(['No longer exported (the code stays in its file, and only the `export` keyword went):', ...unexported.map(item)].join('\n'));
  }
  if (recorded.length > 0) {
    parts.push(['Not in this pull request:', ...recorded.map((entry) => `- ${outcomeLine(entry)}`)].join('\n'));
    if (recorded.some(({ outcome }) => outcome !== 'dropped')) {
      parts.push(
        'To stop autoclean from ever proposing one of these again, add its file, or `file:name`, to the `ignore` list in `.claude/autoclean.json`.',
      );
    }
  }
  parts.push('To take one item out, revert its commit on this branch before merging.');
  parts.push(
    `This run cost about $${spentUsd.toFixed(2)} at list price (Claude Code runs on a subscription, so this is an estimate of usage).`,
  );
  parts.push(keysComment(kept.map(({ candidate }) => candidate.key)));
  return parts.join('\n\n');
}

export function parseCandidateKeys(body) {
  const m = KEYS_COMMENT.exec(body ?? '');
  if (!m) return [];
  try {
    const keys = JSON.parse(m[1]);
    return Array.isArray(keys) ? keys.filter((k) => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

function gh(repoDir, args) {
  const res = runSync('gh', args, { cwd: repoDir, timeoutMs: ghLimits.timeoutMs });
  const command = `gh ${args.join(' ')}`;
  if (res.timedOut) throw new Error(`${command} timed out after ${minutes(ghLimits.timeoutMs)}`);
  if (res.error) throw new Error(`${command} failed: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${command} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`);
  return res.stdout;
}

function listAutocleanPrs(repoDir, state) {
  const out = gh(repoDir, ['pr', 'list', '--state', state, '--json', 'number,url,headRefName,body,mergedAt', '--limit', '100']);
  return JSON.parse(out || '[]').filter((pr) => pr.headRefName?.startsWith('autoclean/'));
}

export function openAutocleanPr(repoDir) {
  const pr = listAutocleanPrs(repoDir, 'open')[0];
  return pr ? { number: pr.number, url: pr.url } : null;
}

export function closedUnmergedAutocleanPrs(repoDir) {
  return listAutocleanPrs(repoDir, 'closed')
    .filter((pr) => !pr.mergedAt)
    .map(({ number, body }) => ({ number, body }));
}

// Pushes the commit `sha` as the branch, by sha rather than by name, so the pull request holds
// exactly the commits the run checked, then opens the pull request.
export function deliver({ repoDir, wtPath, remote, baseBranch, branch, sha, title, body }) {
  if (!remote) return { kind: 'branch', branch };
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha ?? '')) throw new Error(`deliver needs the full sha to push, got ${JSON.stringify(sha)}`);
  git(wtPath, 'push', '-u', 'origin', `${sha}:refs/heads/${branch}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-pr-'));
  const bodyFile = path.join(tmp, 'body.md');
  try {
    fs.writeFileSync(bodyFile, body);
    const out = gh(repoDir, ['pr', 'create', '--base', baseBranch, '--head', branch, '--title', title, '--body-file', bodyFile]);
    return { kind: 'pr', url: out.trim().split('\n').pop() };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
