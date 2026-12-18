import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KIND_ORDER } from './candidates.mjs';
import { git } from './git.mjs';
import { runSync, minutes } from './proc.mjs';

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

function joinList(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

export function prTitle(candidates) {
  const counts = new Map();
  for (const c of candidates) counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
  const groups = [...counts].sort((a, b) => b[1] - a[1] || kindRank(a[0]) - kindRank(b[0]));
  return `Remove ${joinList(groups.map(([kind, n]) => phrase(kind, n)))}`;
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

export function prBody({ kept, recorded, spentUsd }) {
  const parts = [
    "autoclean found these items unused and removed them one commit at a time. Each removal passed this repo's check and four reviewers.",
  ];
  parts.push(
    [
      'Removed:',
      ...kept.map(({ sha, candidate }) => `- \`${candidate.name}\` in \`${candidate.file}\` line ${candidate.line}, commit ${sha.slice(0, 7)}. ${finding(candidate)}`),
    ].join('\n'),
  );
  if (recorded.length > 0) {
    parts.push(
      [
        'Skipped or failed, and left alone:',
        ...recorded.map(({ candidate, outcome, reason }) => `- \`${candidate.name}\` in \`${candidate.file}\`, ${outcome}: ${reason}`),
      ].join('\n'),
    );
    if (recorded.some(({ outcome }) => outcome !== 'dropped')) {
      parts.push(
        'To stop autoclean from ever proposing one of these again, add its file, or `file:name`, to the `ignore` list in `.claude/autoclean.json`.',
      );
    }
  }
  parts.push('To undo one removal, run `git revert <sha>` with the commit listed above.');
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
