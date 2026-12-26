import path from 'node:path';
import { isTestPath } from './config.mjs';

export const KIND_ORDER = ['import', 'variable', 'attribute', 'property', 'unreachable', 'method', 'function', 'class', 'export', 'type', 'file'];

// Paths that are never touched, whatever the repo config says (docs are records, not code).
export const NEVER_CANDIDATES = ['docs/**'];

export function candidateKey({ finder, kind, file, name }) {
  return `${finder}:${kind}:${file}:${name}`;
}

function isIgnored(c, ignore) {
  return ignore.some((entry) => entry === `${c.file}:${c.name}` || path.matchesGlob(c.file, entry));
}

function kindRank(kind) {
  const i = KIND_ORDER.indexOf(kind);
  return i === -1 ? KIND_ORDER.length : i;
}

function compare(a, b) {
  return (
    b.confidence - a.confidence ||
    kindRank(a.kind) - kindRank(b.kind) ||
    a.file.localeCompare(b.file) ||
    a.line - b.line
  );
}

// Keys the finders report at more than one place: two unreachable blocks after `return` in one
// file, say, or two unused methods of the same name in different classes. Such a key can't tell
// the items apart, in the static check or in the state file, so neither is proposed. The same
// item reported twice, at the same line, is not a clash.
function clashingKeys(all) {
  const lines = new Map();
  for (const c of all) lines.set(c.key, (lines.get(c.key) ?? new Set()).add(c.line));
  return new Set([...lines].filter(([, at]) => at.size > 1).map(([key]) => key));
}

function firstPerKey() {
  const seen = new Set();
  return (c) => {
    if (seen.has(c.key)) return false;
    seen.add(c.key);
    return true;
  };
}

export function selectCandidates(all, { config, tracked, isRecorded }) {
  const clashing = clashingKeys(all);
  return all
    .filter((c) => !clashing.has(c.key))
    .filter((c) => !NEVER_CANDIDATES.some((pattern) => path.matchesGlob(c.file, pattern)))
    .filter((c) => !isTestPath(c.file, config.testPaths))
    .filter((c) => !isIgnored(c, config.ignore))
    .filter((c) => tracked.has(c.file))
    .filter((c) => !isRecorded(c))
    .sort(compare)
    .filter(firstPerKey())
    .slice(0, config.maxRemovals);
}
