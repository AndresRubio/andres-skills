#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runRepo, findCandidates, REPO_BUDGET_USD } from './lib/run.mjs';
import { sweep, SWEEP_BUDGET_USD } from './lib/sweep.mjs';
import { writeSummary } from './lib/report.mjs';

const USAGE = `Usage:
  node autoclean.mjs run [repo] [--budget <usd>]
  node autoclean.mjs sweep <folder> [--repo-budget <usd>] [--sweep-budget <usd>]
  node autoclean.mjs find [repo]

run     removes unused code from one repo and opens at most one pull request (default budget $${REPO_BUDGET_USD})
sweep   runs every repo in the folder that has .claude/autoclean.json (default $${REPO_BUDGET_USD} per repo, $${SWEEP_BUDGET_USD} in all)
find    lists the candidates a run would try, without calling any model
With no repo, run and find use the git repo of the current folder.
`;

class UsageError extends Error {}

function localDate() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function usd(value, flag, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (value.trim() === '' || !Number.isFinite(n) || n < 0) throw new UsageError(`${flag} needs an amount in dollars, got ${JSON.stringify(value)}`);
  return n;
}

function parse(argv, options, maxPositionals) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (parsed.positionals.length > maxPositionals) throw new UsageError(`unexpected argument ${parsed.positionals[maxPositionals]}`);
  return parsed;
}

// The top folder of the git repo that holds dir, so a subfolder never becomes the repo's name.
function repoRoot(dir) {
  const res = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
  if (res.error || res.status !== 0) throw new Error(`${dir} is not inside a git repo`);
  return res.stdout.trim();
}

const repoArg = (positionals) => repoRoot(positionals[0] ? path.resolve(positionals[0]) : process.cwd());

function printSummary(date, results) {
  const file = writeSummary(date, results);
  process.stdout.write(`${file}\n\n${fs.readFileSync(file, 'utf8')}`);
  return results.some((r) => r.status === 'error') ? 1 : 0;
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'run') {
    const { values, positionals } = parse(rest, { budget: { type: 'string' } }, 1);
    const budgetUsd = usd(values.budget, '--budget', REPO_BUDGET_USD);
    const date = localDate();
    return printSummary(date, [await runRepo(repoArg(positionals), { date, budgetUsd })]);
  }
  if (command === 'sweep') {
    const { values, positionals } = parse(rest, { 'repo-budget': { type: 'string' }, 'sweep-budget': { type: 'string' } }, 1);
    if (!positionals[0]) throw new UsageError('sweep needs the projects folder');
    const repoBudgetUsd = usd(values['repo-budget'], '--repo-budget', REPO_BUDGET_USD);
    const sweepBudgetUsd = usd(values['sweep-budget'], '--sweep-budget', SWEEP_BUDGET_USD);
    const date = localDate();
    return printSummary(date, await sweep(path.resolve(positionals[0]), { date, repoBudgetUsd, sweepBudgetUsd }));
  }
  if (command === 'find') {
    const { positionals } = parse(rest, {}, 1);
    const candidates = await findCandidates(repoArg(positionals));
    for (const c of candidates) process.stdout.write(`${c.key}  ${c.evidence}\n`);
    return 0;
  }
  throw new UsageError(command ? `unknown command ${command}` : 'no command given');
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    if (err instanceof UsageError) {
      process.stderr.write(`autoclean: ${err.message}\n\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`autoclean: ${err.message}\n`);
    process.exitCode = 1;
  },
);
