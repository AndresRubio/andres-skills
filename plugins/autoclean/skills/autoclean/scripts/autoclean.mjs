#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runRepo, findCandidates, REPO_BUDGET_USD } from './lib/run.mjs';
import { sweep, SWEEP_BUDGET_USD } from './lib/sweep.mjs';
import { writeSummary } from './lib/report.mjs';
import { Stopped, requestStop, stopRequested } from './lib/proc.mjs';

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

const signalExit = (signal) => 128 + os.constants.signals[signal];

// Ctrl-C, SIGTERM or a closed terminal stops the run: the agent, check or finder that is running
// is killed, the worktree and its branch are removed, and the summary says the run was stopped.
// A second signal exits without cleaning up. A git or gh command runs without giving the handler
// a turn, so either one takes effect once the command that is running returns.
//
// After a closed terminal, writing to it fails, and the first use of a stream that was never
// opened can hang. So both streams are opened here, at the start, their write errors are ignored,
// and the stop comes before the message.
function stopOnSignals() {
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      const again = stopRequested() !== null;
      requestStop(signal);
      if (again) process.exit(signalExit(signal));
      process.stderr.write(`autoclean: got ${signal}, stopping. Send it again to exit without cleaning up.\n`);
    });
  }
}

function printSummary(date, results, options) {
  const file = writeSummary(date, results, options);
  process.stdout.write(`${file}\n\n${fs.readFileSync(file, 'utf8')}`);
  if (stopRequested()) return signalExit(stopRequested());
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
    const { results, notStarted } = await sweep(path.resolve(positionals[0]), { date, repoBudgetUsd, sweepBudgetUsd });
    return printSummary(date, results, { notStarted });
  }
  if (command === 'find') {
    const { positionals } = parse(rest, {}, 1);
    const candidates = await findCandidates(repoArg(positionals));
    for (const c of candidates) process.stdout.write(`${c.key}  ${c.evidence}\n`);
    return 0;
  }
  throw new UsageError(command ? `unknown command ${command}` : 'no command given');
}

stopOnSignals();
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
    process.exitCode = err instanceof Stopped ? signalExit(err.signal) : 1;
  },
);
