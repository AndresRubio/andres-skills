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

function firstPerKey() {
  const seen = new Set();
  return (c) => {
    if (seen.has(c.key)) return false;
    seen.add(c.key);
    return true;
  };
}

export function selectCandidates(all, { config, tracked, isRecorded }) {
  return all
    .filter((c) => !NEVER_CANDIDATES.some((pattern) => path.matchesGlob(c.file, pattern)))
    .filter((c) => !isTestPath(c.file, config.testPaths))
    .filter((c) => !isIgnored(c, config.ignore))
    .filter((c) => tracked.has(c.file))
    .filter((c) => !isRecorded(c))
    .sort(compare)
    .filter(firstPerKey())
    .slice(0, config.maxRemovals);
}
