import path from 'node:path';
import { isTestPath } from './config.mjs';

const KIND_ORDER = ['import', 'variable', 'attribute', 'property', 'unreachable', 'method', 'function', 'class', 'export', 'type', 'file'];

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

export function selectCandidates(all, { config, tracked, isRecorded }) {
  return all
    .filter((c) => !isTestPath(c.file, config.testPaths))
    .filter((c) => !isIgnored(c, config.ignore))
    .filter((c) => tracked.has(c.file))
    .filter((c) => !isRecorded(c))
    .sort(compare)
    .slice(0, config.maxRemovals);
}
