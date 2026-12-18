import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isTestPath } from './config.mjs';
import { candidateKey } from './candidates.mjs';

const VULTURE_LINE = /^(.+?):(\d+): (?:unused (\w+) '(.+)'|unreachable code (after '.+?')) \((\d+)% confidence/;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

export class FinderError extends Error {
  constructor(tool, detail) {
    super(`${tool} failed: ${detail}`);
    this.name = 'FinderError';
    this.tool = tool;
  }
}

function makeCandidate({ finder, kind, file, name, line, confidence, evidence }) {
  return { key: candidateKey({ finder, kind, file, name }), finder, kind, name, file, line, confidence, evidence };
}

export function parseVulture(text) {
  const found = [];
  for (const raw of text.split('\n')) {
    const evidence = raw.trimEnd();
    const m = VULTURE_LINE.exec(evidence);
    if (!m) continue;
    const [, file, line, kind, name, unreachable, confidence] = m;
    found.push(
      makeCandidate({
        finder: 'vulture',
        kind: kind ?? 'unreachable',
        file: file.replace(/^\.\//, ''),
        name: name ?? unreachable,
        line: Number(line),
        confidence: Number(confidence),
        evidence,
      }),
    );
  }
  return found;
}

function knipCandidate(file, kind, name, line, evidence) {
  return makeCandidate({ finder: 'knip', kind, file, name, line, confidence: 100, evidence });
}

export function parseKnip(report) {
  const found = [];
  for (const file of report.files ?? []) {
    found.push(knipCandidate(file, 'file', file, 1, `${file}: unused file`));
  }
  for (const issue of report.issues ?? []) {
    const { file } = issue;
    if ((issue.files ?? []).length > 0) found.push(knipCandidate(file, 'file', file, 1, `${file}: unused file`));
    for (const [list, kind] of [[issue.exports, 'export'], [issue.types, 'type']]) {
      for (const item of list ?? []) {
        found.push(knipCandidate(file, kind, item.name, item.line ?? 1, `${file}:${item.line ?? 1}: unused ${kind} '${item.name}'`));
      }
    }
  }
  return found;
}

export function scriptTargets(pyprojectText) {
  const targets = [];
  let inScripts = false;
  for (const raw of pyprojectText.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inScripts = line === '[project.scripts]';
      continue;
    }
    if (!inScripts) continue;
    const m = /^[^=]+=\s*["']([^"']+)["']/.exec(line);
    const target = m?.[1].split(':')[1];
    if (target) targets.push(target.trim());
  }
  return targets;
}

function runTool(tool, command, args, cwd, okCodes) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === 'ENOENT') return reject(new FinderError(tool, `${command} was not found on PATH`));
      if (typeof err.code === 'number' && okCodes.includes(err.code)) return resolve(stdout);
      reject(new FinderError(tool, `exit ${err.code ?? err.signal}: ${String(stderr).trim() || err.message}`));
    });
  });
}

function trackedFiles(dir) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES })
    .split('\0')
    .filter(Boolean);
}

async function runVulture(dir, config) {
  const args = [
    'vulture', '.',
    '--min-confidence', '60',
    '--exclude', '.venv,venv,node_modules,build,dist',
    '--ignore-decorators', config.decorators.join(','),
  ];
  const pyproject = path.join(dir, 'pyproject.toml');
  if (fs.existsSync(pyproject)) {
    const names = scriptTargets(fs.readFileSync(pyproject, 'utf8'));
    if (names.length > 0) args.push('--ignore-names', names.join(','));
  }
  return parseVulture(await runTool('vulture', 'uvx', args, dir, [3]));
}

async function runKnip(dir) {
  const out = await runTool('knip', 'npx', ['-y', 'knip', '--reporter', 'json', '--no-progress'], dir, [1]);
  let report;
  try {
    report = JSON.parse(out);
  } catch (err) {
    throw new FinderError('knip', `output is not JSON: ${err.message}`);
  }
  return parseKnip(report);
}

export async function runFinders(dir, config) {
  const tracked = trackedFiles(dir);
  const found = [];
  if (tracked.some((f) => f.endsWith('.py') && !isTestPath(f, config.testPaths))) {
    found.push(...(await runVulture(dir, config)));
  }
  if (fs.existsSync(path.join(dir, 'package.json'))) {
    found.push(...(await runKnip(dir)));
  }
  return found;
}
