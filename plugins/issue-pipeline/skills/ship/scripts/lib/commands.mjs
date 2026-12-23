import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseSource } from './source.mjs';
import { branchName, keyFromBranch, worktreePath } from './naming.mjs';
import { loadConfig } from './config.mjs';
import { formatMarker, parseMarker, defaultRun } from './marker.mjs';
import { lockStatus, PIPELINE_BOTS } from './lock.mjs';
import { checkEligibility, LANES } from './eligibility.mjs';
import { ghJson, ghText, isRepoSlug, fetchSplitParent, fetchIssue, fetchPr, fetchFixPr, currentRepo, fetchActiveRuns, fetchPrComments, fetchMergedPr, postPrComment, postIssueComment } from './github.mjs';
import { computeVerdict, formatVerdictBody, latestVerdict, verdictHistory, revisionRounds, SHA_RE } from './verdict.mjs';
import { fixRunBudget } from './fix-runs.mjs';
import { waitingFor, KEY_RE } from './runs.mjs';
import { splitInto } from './split.mjs';
import { gradeVerdict } from './grade.mjs';
import { findFreePort, diffSize } from './runtime.mjs';
import { takeScreenshot } from './chrome.mjs';
import { startPreview, stopPreview } from './preview.mjs';
import { createWorktree, isolateInPlace, removeWorktreeIfEmpty } from './worktree.mjs';
import { diffRisk } from './diff-risk.mjs';
import { startMerge, commitMerge, abortMerge } from './fix-merge.mjs';
import { revertCheck, changedTestFiles } from './revert-check.mjs';
import { landedRange } from './landed.mjs';
import { STAGE_POLICY, stageMark, readStages, stageTimings, loadUsage, buildRun, appendRun, refuseSymlink, readRunFile, sameRun, summaryLine } from './run-record.mjs';
import { runReady, realDeps } from './ready-run.mjs';
import { runSweep, realSweepDeps } from './sweep-run.mjs';
import { laneTarget } from './lane.mjs';
import { sessionStarted, sessionTrace, notStartedBody, notStartedEdits, attemptComments, lockLeft, endingEdits, stoppedBody, STOP_REASONS, recordStop, stopReason, stoppedBeforeLockBody } from './ship-status.mjs';
import { defaultVars, installFiles } from './setup.mjs';
import { formatScoreBody } from './score.mjs';
import { formatPostmergeBody, notReviewable } from './postmerge.mjs';
import { runPostmergeDispatch, realPostmergeDeps, postmergeStatus, leftNoComment, MISSING_REASON } from './postmerge-run.mjs';
import { hydrate } from './hydrate-run.mjs';
import { aggregate, formatTable } from './metrics.mjs';
import { collectRows } from './metrics-run.mjs';

// The split parent of a bot-written issue, read from the issue as the API returns it now. Nothing
// about the parent comes from the webhook payload, which only decides whether to look.
function splitParentOf(repo, eventName, payload) {
  if (eventName !== 'issues' && eventName !== 'issue_comment') return null;
  const n = payload.issue?.number;
  if (!PIPELINE_BOTS.has(payload.issue?.user?.login) || !Number.isSafeInteger(n) || n < 1) return null;
  if (!isRepoSlug(repo)) throw new UsageError(`--repo must be owner/name, got ${JSON.stringify(repo)}`);
  return fetchSplitParent(repo, ghJson(['api', `repos/${repo}/issues/${n}`]));
}

export class UsageError extends Error {}

// Carries a result object that the CLI prints on stdout before exiting 1 (verdict-status).
export class ExitError extends Error {
  constructor(result) {
    super('exit');
    this.result = result;
  }
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

// A resumed run never regrades, so a missing grade or verdict file reads as null with one JSON line on
// stderr. Only ENOENT counts as missing. A file that exists but is not a JSON object with a verdict key
// reads as an error (exit 1).
function readVerdictFile(file) {
  if (!file) return null;
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw new Error(`${file} cannot be read: ${err?.message ?? err}`);
    process.stderr.write(`${JSON.stringify({ warning: `${file} not found, recorded null` })}\n`);
    return null;
  }
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} is not a JSON object with a verdict`);
  return data.verdict ?? null;
}

// The issue a fix run keyed PR-<n> locks: the one its pull request's pipeline/<N>-… branch names.
// Null for a pull request that is not on a pipeline branch of a numbered issue. A pull request that
// cannot be read is an error, like any other failed gh call.
function issueBehindPr(repo, key) {
  const branch = fetchPr(repo, key.slice('PR-'.length)).headRefName;
  let issue;
  try { issue = keyFromBranch(branch); } catch { return null; }
  return /^\d+$/.test(issue) ? issue : null;
}

// A full ISO 8601 date or date-time. Date.parse alone takes '5' or '2026'.
export const isIsoDate = (text) => /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(text) && Number.isFinite(Date.parse(text));

export function parse(argv, options = {}, positionals = 0) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (parsed.positionals.length !== positionals) {
    throw new UsageError(`expected ${positionals} positional argument(s), got ${parsed.positionals.length}`);
  }
  return { ...parsed.values, _: parsed.positionals };
}

export function required(values, ...names) {
  for (const name of names) {
    if (values[name] === undefined) throw new UsageError(`--${name} is required`);
  }
}

// How long active-runs --expect-locked and waiting-for --expect wait before their one retry.
function recountDelayMs(env = process.env) {
  const raw = env.ISSUE_PIPELINE_RECOUNT_DELAY_MS;
  if (raw === undefined || raw === '') return 5000;
  if (!/^\d+$/.test(raw)) throw new UsageError('ISSUE_PIPELINE_RECOUNT_DELAY_MS must be an integer >= 0');
  return Number(raw);
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function issueNumber(value) {
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new UsageError('--issue must be a positive integer');
  return Number(value);
}

function sha(value, option) {
  if (!SHA_RE.test(value ?? '')) throw new UsageError(`${option} must be a 40-character SHA`);
  return value;
}
const headSha = (value) => sha(value, '--head');
function prNumber(value) {
  if (!/^\d+$/.test(value ?? '') || Number(value) < 1) throw new UsageError('--pr must be a positive integer');
  return Number(value);
}
function maxRuns(value) {
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new UsageError('--max must be a positive integer');
  return Number(value);
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// The path with symlinks resolved through its deepest existing ancestor; the parts below that do not
// exist yet, so they cannot be links. A link that does not resolve (dangling, a loop) is refused.
function realTarget(target) {
  const rest = [];
  let at = target;
  for (;;) {
    try {
      lstatSync(at);
      break;
    } catch {
      const up = path.dirname(at);
      if (up === at) return null;
      rest.unshift(path.basename(at));
      at = up;
    }
  }
  try {
    return path.join(realpathSync(at), ...rest);
  } catch {
    return null;
  }
}

// The post-merge comment for one merged pull request. The merge commit, the head and the verdict at the
// merge come from GitHub, never from the session.
function postmergeBody(pr, comments, content) {
  return formatPostmergeBody({
    marker: formatMarker('postmerge'), mergeCommit: pr.mergeCommit.oid, head: pr.headRefOid,
    verdict: latestVerdict(comments, pr.headRefOid)?.verdict ?? null, ...content,
  });
}

function nowOption(value) {
  if (value === undefined) return new Date();
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new UsageError('--now must be an ISO date');
  return d;
}

const PLUGIN_JSON = new URL('../../../../.claude-plugin/plugin.json', import.meta.url);

export const COMMANDS = {
  verdict: (argv) => {
    const v = parse(argv, { head: { type: 'string' }, 'findings-file': { type: 'string' }, 'diff-risk-file': { type: 'string' }, model: { type: 'string' }, reason: { type: 'string' }, run: { type: 'string' }, now: { type: 'string' } });
    required(v, 'head', 'findings-file');
    const head = headSha(v.head);
    const findings = readJson(v['findings-file']);
    const diffRisk = v['diff-risk-file'] ? (readJson(v['diff-risk-file']).hits ?? []) : [];
    const verdict = v.reason ? 'human-decision-needed' : computeVerdict(findings);
    const marker = formatMarker('verdict', { run: v.run ?? defaultRun(), now: v.now ? new Date(v.now) : new Date() });
    return { verdict, body: formatVerdictBody({ verdict, head, findings, diffRisk, model: v.model ?? null, reason: v.reason ?? null, marker }) };
  },
  'verdict-latest': (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, pr: { type: 'string' }, head: { type: 'string' } });
    required(v, 'repo', 'pr', 'head');
    return latestVerdict(fetchPrComments(v.repo, prNumber(v.pr)), headSha(v.head)) ?? { verdict: null };
  },
  // Every head's newest verdict, oldest first, for the reviewer to read as data (review skill, Setup).
  'verdict-history': (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, pr: { type: 'string' } });
    required(v, 'repo', 'pr');
    const comments = fetchPrComments(v.repo, prNumber(v.pr));
    return { revisionRounds: revisionRounds(comments), verdicts: verdictHistory(comments) };
  },
  'verdict-status': (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, pr: { type: 'string' }, head: { type: 'string' }, 'post-missing': { type: 'boolean' } });
    required(v, 'repo', 'pr', 'head');
    const head = headSha(v.head);
    const found = latestVerdict(fetchPrComments(v.repo, prNumber(v.pr)), head);
    if (found) {
      const result = { verdict: found.verdict, source: 'comment' };
      if (found.verdict !== 'accepted') throw new ExitError(result);
      return result;
    }
    if (v['post-missing']) {
      // A cancelled or superseded review must not post "did not complete" for a head nobody needs.
      if (fetchPr(v.repo, prNumber(v.pr)).headRefOid !== head) throw new ExitError({ verdict: 'human-decision-needed', source: 'stale' });
      const marker = formatMarker('verdict');
      postPrComment(v.repo, prNumber(v.pr), formatVerdictBody({ verdict: 'human-decision-needed', head, findings: [], diffRisk: [], reason: 'review did not complete', marker }));
      throw new ExitError({ verdict: 'human-decision-needed', source: 'posted' });
    }
    throw new ExitError({ verdict: 'human-decision-needed', source: 'missing' });
  },
  // A stop before the lock that a stage makes on purpose: records which one, so that ship-status
  // leaves the issue alone. Only a reason from STOP_REASONS is taken.
  stopped: (argv) => {
    const v = parse(argv, { 'run-dir': { type: 'string' }, reason: { type: 'string' } });
    required(v, 'run-dir', 'reason');
    if (!STOP_REASONS.includes(v.reason)) throw new UsageError(`--reason must be one of ${STOP_REASONS.join(', ')}`);
    return recordStop(v['run-dir'], v.reason);
  },
  // After the Claude step of pipeline-ship: did this attempt start, and did it end properly? A session
  // can end as a success having done nothing, having stopped before the lock without recording why
  // (`stopped`), or having taken the lock and stopped. With
  // --post-missing, each case gets a `blocked` comment and `needs-decision` on the issue and exit 1,
  // so the owner hears about it and the sweep stops starting the issue again; a lock this attempt
  // left behind is released too. An attempt that posted its ending comment and stopped before
  // changing the labels gets those label changes and exit 0. --since is when this attempt began: an earlier attempt of the same
  // Actions run carries the same run link and must not stand in for this one. A fix run is keyed by
  // its pull request, and the issue it locks is the one its pipeline/<N>-… branch names.
  'ship-status': (argv) => {
    const v = parse(argv, { home: { type: 'string' }, repo: { type: 'string' }, key: { type: 'string' }, since: { type: 'string' }, 'execution-file': { type: 'string' }, 'post-missing': { type: 'boolean' } });
    required(v, 'home', 'key');
    if (!KEY_RE.test(v.key)) throw new UsageError('--key must be a run key: an issue number or PR-<n>');
    if (v.since !== undefined && !isIsoDate(v.since)) throw new UsageError('--since must be an ISO date-time');
    const folder = sessionStarted(v.home);
    const folderOnly = () => {
      if (!folder) throw new ExitError({ started: false, source: 'missing' });
      return { started: true };
    };
    if (!v['post-missing']) return folderOnly();
    required(v, 'repo');
    if (!isRepoSlug(v.repo)) throw new UsageError(`--repo must be owner/name, got ${JSON.stringify(v.repo)}`);
    const issue = /^\d+$/.test(v.key) ? v.key : issueBehindPr(v.repo, v.key);
    if (!issue) return folderOnly();
    const run = defaultRun();
    const comments = fetchPrComments(v.repo, issue);
    const labels = ghJson(['issue', 'view', issue, '--repo', v.repo, '--json', 'labels']).labels.map((l) => l.name);
    const edit = (flag, label) => ghText(['issue', 'edit', issue, '--repo', v.repo, flag, label]);
    // The run folder is looked for where the workflow says the home is. An attempt that commented on
    // the issue started, wherever its folder went, so it is never told that it did not.
    const commented = attemptComments(run, comments, v.since).length > 0;
    if (!folder && !commented) {
      const edits = notStartedEdits(labels);
      postIssueComment(v.repo, issue, notStartedBody(formatMarker('blocked', { run }), run, edits, sessionTrace(v['execution-file'])));
      for (const [flag, label] of edits) edit(flag, label);
      throw new ExitError({ started: false, source: 'posted' });
    }
    // Every lock comes with a comment, so an attempt that posted nothing never took it.
    if (!commented) {
      const reason = stopReason(v.home);
      if (reason) return { started: true, stopped: reason };
      const edits = notStartedEdits(labels);
      postIssueComment(v.repo, issue, stoppedBeforeLockBody(formatMarker('blocked', { run }), run, edits, sessionTrace(v['execution-file'])));
      for (const [flag, label] of edits) edit(flag, label);
      throw new ExitError({ started: true, locked: false, source: 'posted' });
    }
    const lock = lockLeft(run, { labels, comments, since: v.since });
    if (lock.left === 'held') {
      // What the stop procedure does in automatic mode: the comment, needs-decision, then the lock
      // and pipeline-go with it.
      postIssueComment(v.repo, issue, stoppedBody(formatMarker('blocked', { run }), run, sessionTrace(v['execution-file'])));
      for (const [flag, label] of endingEdits('blocked', labels)) edit(flag, label);
      throw new ExitError({ started: true, finished: false, source: 'posted' });
    }
    if (lock.left === 'ended') {
      for (const [flag, label] of endingEdits(lock.kind, labels)) edit(flag, label);
      return { started: true, unlocked: true, after: lock.kind };
    }
    return { started: true };
  },
  version: (argv) => {
    parse(argv);
    return { version: readJson(PLUGIN_JSON).version };
  },
  source: (argv) => parseSource(parse(argv, {}, 1)._[0]),
  'branch-name': (argv) => {
    const v = parse(argv, { key: { type: 'string' }, title: { type: 'string' }, 'issue-file': { type: 'string' } });
    required(v, 'key');
    if ((v.title !== undefined) === (v['issue-file'] !== undefined)) {
      throw new UsageError('exactly one of --title or --issue-file is required');
    }
    let title = v.title;
    if (v['issue-file'] !== undefined) {
      const issue = readJson(v['issue-file']);
      if (typeof issue.title !== 'string') throw new Error(`${v['issue-file']} has no string "title" field`);
      title = issue.title;
    }
    return { branch: branchName(v.key, title) };
  },
  'key-from-branch': (argv) => ({ key: keyFromBranch(parse(argv, {}, 1)._[0]) }),
  'worktree-path': (argv) => {
    const v = parse(argv, { 'repo-root': { type: 'string' }, key: { type: 'string' } });
    required(v, 'repo-root', 'key');
    return { path: worktreePath(v['repo-root'], v.key) };
  },
  setup: (argv) => {
    const v = parse(argv, { 'repo-root': { type: 'string' }, 'plugin-repo': { type: 'string' }, 'plugin-ref': { type: 'string' }, 'plugin-subdir': { type: 'string' }, marketplace: { type: 'string' }, 'ci-workflows': { type: 'string' }, force: { type: 'boolean' } });
    required(v, 'repo-root');
    const vars = defaultVars({
      ciWorkflows: v['ci-workflows'] ? v['ci-workflows'].split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      pluginRepo: v['plugin-repo'], pluginRef: v['plugin-ref'], pluginSubdir: v['plugin-subdir'], marketplace: v.marketplace,
    });
    return { vars, ...installFiles(v['repo-root'], vars, { force: Boolean(v.force) }) };
  },
  config: (argv) => {
    const v = parse(argv, { 'repo-root': { type: 'string' }, ref: { type: 'string' } });
    return loadConfig(v['repo-root'] ?? process.cwd(), { ref: v.ref });
  },
  marker: (argv) => {
    const v = parse(argv, { run: { type: 'string' }, now: { type: 'string' } }, 1);
    return formatMarker(v._[0], { run: v.run ?? defaultRun(), now: v.now ? new Date(v.now) : new Date() });
  },
  'parse-marker': (argv) => {
    parse(argv);
    return parseMarker(readFileSync(0, 'utf8'));
  },
  'lock-status': (argv) => {
    const v = parse(argv, { 'issue-file': { type: 'string' }, 'ttl-hours': { type: 'string' }, now: { type: 'string' } });
    required(v, 'issue-file', 'ttl-hours');
    return lockStatus(readJson(v['issue-file']), { ttlHours: Number(v['ttl-hours']), now: v.now ? new Date(v.now) : new Date() });
  },
  'fix-runs': (argv) => {
    const v = parse(argv, { 'issue-file': { type: 'string' }, max: { type: 'string' } });
    required(v, 'issue-file', 'max');
    return fixRunBudget(readJson(v['issue-file']), { max: maxRuns(v.max) });
  },
  // Fix mode's merge of the base branch, in two steps with the session's own work between them: it
  // resolves the files `fix-merge` lists and runs the checks, then `fix-merge-commit` ends the merge.
  // `fix-merge-abort` ends it without a commit, before a stop.
  'fix-merge': (argv) => {
    const v = parse(argv, { base: { type: 'string' }, 'message-file': { type: 'string' }, cwd: { type: 'string' } });
    required(v, 'base', 'message-file');
    return startMerge(v.cwd ?? process.cwd(), { base: v.base, messageFile: path.resolve(v['message-file']) });
  },
  'fix-merge-commit': (argv) => {
    const v = parse(argv, { 'message-file': { type: 'string' }, cwd: { type: 'string' } });
    required(v, 'message-file');
    return commitMerge(v.cwd ?? process.cwd(), { messageFile: path.resolve(v['message-file']) });
  },
  'fix-merge-abort': (argv) => abortMerge(parse(argv, { cwd: { type: 'string' } }).cwd ?? process.cwd()),
  issue: (argv) => {
    const v = parse(argv, { repo: { type: 'string' } }, 1);
    const number = Number(v._[0]);
    if (!Number.isInteger(number) || number < 1) throw new UsageError('issue number must be a positive integer');
    return fetchIssue(v.repo ?? currentRepo(), number);
  },
  // Fix mode's read of its pull request. In Actions the session's own token cannot read checks on a
  // private repository, so the workflow passes its token in ISSUE_PIPELINE_CHECKS_TOKEN for this call.
  pr: (argv) => {
    const v = parse(argv, { repo: { type: 'string' } }, 1);
    required(v, 'repo');
    if (!isRepoSlug(v.repo)) throw new UsageError(`--repo must be owner/name, got ${JSON.stringify(v.repo)}`);
    if (!/^\d+$/.test(v._[0]) || Number(v._[0]) < 1) throw new UsageError('pull request number must be a positive integer');
    const token = process.env.ISSUE_PIPELINE_CHECKS_TOKEN || undefined;
    return fetchFixPr(v.repo, Number(v._[0]), (args) => ghJson(args, { token }));
  },
  'active-runs': async (argv) => {
    const v = parse(argv, {
      repo: { type: 'string' }, issue: { type: 'string' }, 'config-file': { type: 'string' },
      now: { type: 'string' }, 'expect-locked': { type: 'boolean' },
    });
    required(v, 'repo', 'issue', 'config-file');
    const number = issueNumber(v.issue);
    if (v.now !== undefined && Number.isNaN(new Date(v.now).getTime())) throw new UsageError('--now must be an ISO date');
    const delayMs = v['expect-locked'] ? recountDelayMs() : 0;
    const { lockTtlHours, maxParallel } = readJson(v['config-file']);
    if (!(typeof lockTtlHours === 'number' && lockTtlHours > 0) || !(Number.isInteger(maxParallel) && maxParallel >= 1)) {
      throw new Error(`${v['config-file']} has no valid lockTtlHours and maxParallel; write it with the config command`);
    }
    const count = () => fetchActiveRuns(v.repo, number, { ttlHours: lockTtlHours, maxParallel, now: v.now ? new Date(v.now) : new Date() });
    let runs = count();
    if (v['expect-locked'] && runs.self.lockedAt === null) {
      await sleep(delayMs);
      runs = count();
      if (runs.self.lockedAt === null) throw new Error("this run's own lock isn't visible: read lag, or the run outlived lockTtlHours");
    }
    return runs;
  },
  // Two modes: --issue-file reads a saved issue; --repo --issue --expect fetches the issue and
  // checks that the wait just posted reads back as the expected keys, retrying once for read lag.
  'waiting-for': async (argv) => {
    const v = parse(argv, {
      'issue-file': { type: 'string' }, repo: { type: 'string' }, issue: { type: 'string' }, expect: { type: 'string' },
    });
    const fetchMode = ['repo', 'issue', 'expect'].filter((name) => v[name] !== undefined);
    if (v['issue-file'] !== undefined) {
      if (fetchMode.length) throw new UsageError('use either --issue-file, or --repo with --issue and --expect');
      return { waitingFor: waitingFor(readJson(v['issue-file'])) };
    }
    required(v, 'repo', 'issue', 'expect');
    const number = issueNumber(v.issue);
    const expected = v.expect.split(',').map((key) => key.trim());
    if (!expected.every((key) => KEY_RE.test(key))) throw new UsageError('--expect must be run keys joined by ","');
    const delayMs = recountDelayMs();
    const same = (keys) => keys.length === new Set(expected).size && keys.every((key) => expected.includes(key));
    let keys = waitingFor(fetchIssue(v.repo, number));
    if (!same(keys)) {
      await sleep(delayMs);
      keys = waitingFor(fetchIssue(v.repo, number));
      if (!same(keys)) {
        throw new Error(`the posted wait doesn't read back: expected ${expected.join(', ')}, got ${keys.length ? keys.join(', ') : 'none'}`);
      }
    }
    return { waitingFor: keys };
  },
  // Stage 3 reads the `Split into:` line it just posted back from GitHub before it labels the sub-issues.
  'split-into': async (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, issue: { type: 'string' }, expect: { type: 'string' } });
    required(v, 'repo', 'issue', 'expect');
    const number = issueNumber(v.issue);
    const pieces = v.expect.split(',').map((piece) => piece.trim());
    if (!pieces.every((piece) => /^[1-9]\d*$/.test(piece))) throw new UsageError('--expect must be issue numbers joined by ","');
    const expected = pieces.map(Number);
    const delayMs = recountDelayMs();
    const same = (numbers) => numbers.length === expected.length && numbers.every((n, i) => n === expected[i]);
    let numbers = splitInto(fetchIssue(v.repo, number).comments);
    if (!same(numbers)) {
      await sleep(delayMs);
      numbers = splitInto(fetchIssue(v.repo, number).comments);
      if (!same(numbers)) {
        throw new Error(`the posted split doesn't read back: expected ${expected.join(', ')}, got ${numbers.length ? numbers.join(', ') : 'none'}`);
      }
    }
    return { splitInto: numbers };
  },
  eligibility: (argv) => {
    const v = parse(argv, {
      'issue-file': { type: 'string' }, 'config-file': { type: 'string' }, lane: { type: 'string' },
      'active-runs-file': { type: 'string' }, now: { type: 'string' },
    });
    required(v, 'issue-file', 'config-file', 'lane');
    if (!LANES.includes(v.lane)) throw new UsageError(`--lane must be one of ${LANES.join(', ')}`);
    if (v.lane !== 'manual') required(v, 'active-runs-file');
    return checkEligibility({
      issue: readJson(v['issue-file']),
      config: readJson(v['config-file']),
      lane: v.lane,
      activeRuns: v['active-runs-file'] !== undefined ? readJson(v['active-runs-file']) : undefined,
      now: v.now ? new Date(v.now) : new Date(),
    });
  },
  grade: (argv) => {
    const v = parse(argv, {
      'checklist-file': { type: 'string' }, 'config-file': { type: 'string' }, mode: { type: 'string' },
      'active-runs-file': { type: 'string' },
    });
    required(v, 'checklist-file', 'config-file', 'mode');
    if (!['auto', 'interactive'].includes(v.mode)) throw new UsageError('--mode must be auto or interactive');
    const checklist = readJson(v['checklist-file']);
    if (Array.isArray(checklist?.waitFor) && checklist.waitFor.length && v['active-runs-file'] === undefined) {
      throw new UsageError('--active-runs-file is required when waitFor is not empty');
    }
    return gradeVerdict(checklist, {
      maxPrSize: readJson(v['config-file']).maxPrSize,
      mode: v.mode,
      activeRuns: v['active-runs-file'] !== undefined ? readJson(v['active-runs-file']) : undefined,
    });
  },
  'free-port': async (argv) => {
    const v = parse(argv, { start: { type: 'string' } });
    return { port: await findFreePort(v.start ? Number(v.start) : 5173) };
  },
  'diff-size': (argv) => {
    const v = parse(argv, { base: { type: 'string' }, cwd: { type: 'string' } });
    required(v, 'base');
    return diffSize(v.cwd ?? process.cwd(), v.base);
  },
  'diff-risk': (argv) => {
    const v = parse(argv, { base: { type: 'string' }, cwd: { type: 'string' } });
    required(v, 'base');
    return diffRisk(v.cwd ?? process.cwd(), v.base);
  },
  'revert-check': (argv) => {
    const v = parse(argv, { base: { type: 'string' }, command: { type: 'string' }, cwd: { type: 'string' }, 'timeout-ms': { type: 'string' } });
    required(v, 'base', 'command');
    const timeoutMs = v['timeout-ms'] === undefined ? undefined : Number(v['timeout-ms']);
    if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0)) throw new UsageError('--timeout-ms must be a positive integer');
    return revertCheck(v.cwd ?? process.cwd(), v.base, { command: v.command, timeoutMs });
  },
  // What a merged pull request added to its base, for the postmerge skill to read.
  'landed-range': (argv) => {
    const v = parse(argv, { 'merge-commit': { type: 'string' }, head: { type: 'string' }, 'recorded-base': { type: 'string' }, cwd: { type: 'string' } });
    required(v, 'merge-commit', 'head', 'recorded-base');
    return landedRange(v.cwd ?? process.cwd(), { mergeCommit: sha(v['merge-commit'], '--merge-commit'), head: headSha(v.head), recordedBase: sha(v['recorded-base'], '--recorded-base') });
  },
  ready: async (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, 'repo-root': { type: 'string' }, 'dry-run': { type: 'boolean' }, now: { type: 'string' } });
    required(v, 'repo', 'repo-root');
    if (v.now !== undefined && Number.isNaN(new Date(v.now).getTime())) throw new UsageError('--now must be an ISO date');
    // Reads .claude/pipeline.json from the default branch (origin/HEAD), never from the PR's head.
    const result = await runReady({ repo: v.repo, config: loadConfig(v['repo-root']), now: v.now ? new Date(v.now) : new Date(), dryRun: Boolean(v['dry-run']) }, realDeps(v.repo, { checksToken: process.env.ISSUE_PIPELINE_CHECKS_TOKEN || undefined }));
    if (result.actions.some((a) => a.action === 'error')) throw new ExitError(result);
    return result;
  },
  score: (argv) => {
    const v = parse(argv, { head: { type: 'string' }, 'score-file': { type: 'string' }, model: { type: 'string' }, run: { type: 'string' }, now: { type: 'string' } });
    required(v, 'head', 'score-file');
    const head = headSha(v.head);
    const marker = formatMarker('score', { run: v.run ?? defaultRun(), now: v.now ? new Date(v.now) : new Date() });
    return { body: formatScoreBody({ marker, head, score: readJson(v['score-file']), model: v.model ?? null }) };
  },
  // The post-merge review comment. pipeline-postmerge's session posts what this prints.
  postmerge: (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, pr: { type: 'string' }, 'findings-file': { type: 'string' }, reason: { type: 'string' }, model: { type: 'string' } });
    required(v, 'repo', 'pr');
    if ((v['findings-file'] !== undefined) === (v.reason !== undefined)) throw new UsageError('exactly one of --findings-file or --reason is required');
    const number = prNumber(v.pr);
    const content = v.reason === undefined ? { findings: readJson(v['findings-file']) } : { reason: v.reason };
    const pr = fetchMergedPr(v.repo, number);
    const why = notReviewable(pr);
    if (why) throw new Error(`pull request ${number} gets no post-merge review: ${why}`);
    return { body: postmergeBody(pr, fetchPrComments(v.repo, number), { ...content, model: v.model ?? null }) };
  },
  // Whether pipeline-postmerge has anything to review. With --post-missing, run after the session: when
  // the attempt that began at --since left no comment, one with a reason goes on the pull request, so
  // that the merge counts as tried, and the exit code is 1.
  'postmerge-status': (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, pr: { type: 'string' }, 'post-missing': { type: 'boolean' }, since: { type: 'string' } });
    required(v, 'repo', 'pr');
    if (Boolean(v['post-missing']) !== (v.since !== undefined)) throw new UsageError('--post-missing and --since go together');
    if (v.since !== undefined && !isIsoDate(v.since)) throw new UsageError('--since must be an ISO date-time');
    const number = prNumber(v.pr);
    const pr = fetchMergedPr(v.repo, number);
    const comments = fetchPrComments(v.repo, number);
    if (!v['post-missing']) return postmergeStatus({ pr, comments });
    if (!leftNoComment({ pr, comments, since: v.since })) return { posted: false };
    postPrComment(v.repo, number, postmergeBody(pr, comments, { reason: MISSING_REASON }));
    throw new ExitError({ posted: true });
  },
  // Dispatches pipeline-postmerge for each merge that still needs its review. A dispatch that fails is
  // reported in the result and never fails the step (post-merge review amendment).
  'postmerge-dispatch': (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, 'repo-root': { type: 'string' }, 'dry-run': { type: 'boolean' }, now: { type: 'string' } });
    required(v, 'repo', 'repo-root');
    // Reads .claude/pipeline.json from the default branch (origin/HEAD), as ready does.
    return runPostmergeDispatch({ config: loadConfig(v['repo-root']), now: nowOption(v.now), dryRun: Boolean(v['dry-run']) }, realPostmergeDeps(v.repo));
  },
  sweep: (argv) => {
    const v = parse(argv, { repo: { type: 'string' }, 'repo-root': { type: 'string' }, 'dry-run': { type: 'boolean' }, now: { type: 'string' } });
    required(v, 'repo', 'repo-root');
    if (v.now !== undefined && Number.isNaN(new Date(v.now).getTime())) throw new UsageError('--now must be an ISO date');
    // Reads .claude/pipeline.json from the default branch (origin/HEAD), as ready does.
    const result = runSweep({ config: loadConfig(v['repo-root']), now: v.now ? new Date(v.now) : new Date(), dryRun: Boolean(v['dry-run']) }, realSweepDeps(v.repo));
    if (result.errors.length) throw new ExitError(result);
    return result;
  },
  'lane-target': (argv) => {
    const v = parse(argv, { 'event-file': { type: 'string' }, 'event-name': { type: 'string' }, repo: { type: 'string' } });
    required(v, 'event-file', 'event-name', 'repo');
    const payload = readJson(v['event-file']);
    const namesPr = v['event-name'] === 'workflow_dispatch' && Boolean(payload.inputs?.pr);
    const openPrs = v['event-name'] === 'issue_comment' || namesPr
      ? ghJson(['pr', 'list', '--repo', v.repo, '--state', 'open', '--limit', '500', '--json', 'number,headRefName,isCrossRepository,labels'])
      : [];
    return laneTarget({ name: v['event-name'], payload }, { openPrs, parent: splitParentOf(v.repo, v['event-name'], payload) });
  },
  screenshot: async (argv) => {
    const v = parse(argv, { url: { type: 'string' }, out: { type: 'string' }, width: { type: 'string' }, height: { type: 'string' } });
    required(v, 'url', 'out');
    return await takeScreenshot(v.url, v.out, { width: Number(v.width ?? 1280), height: Number(v.height ?? 800) });
  },
  'preview-start': async (argv) => {
    const v = parse(argv, {
      'config-file': { type: 'string' }, port: { type: 'string' }, cwd: { type: 'string' },
      log: { type: 'string' }, 'pid-file': { type: 'string' }, 'timeout-ms': { type: 'string' },
    });
    required(v, 'config-file', 'port', 'cwd', 'log', 'pid-file');
    return await startPreview({
      config: readJson(v['config-file']),
      port: Number(v.port),
      cwd: v.cwd,
      logFile: v.log,
      pidFile: v['pid-file'],
      timeoutMs: v['timeout-ms'] !== undefined ? Number(v['timeout-ms']) : undefined,
    });
  },
  'stage-mark': (argv) => {
    const v = parse(argv, { 'run-dir': { type: 'string' }, stage: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, now: { type: 'string' } });
    required(v, 'run-dir', 'stage');
    if (!Object.hasOwn(STAGE_POLICY, v.stage)) throw new UsageError(`--stage must be one of ${Object.keys(STAGE_POLICY).join(', ')}`);
    return stageMark(v['run-dir'], { stage: v.stage, model: v.model, effort: v.effort, now: nowOption(v.now) });
  },
  'run-record': (argv) => {
    const v = parse(argv, {
      'run-dir': { type: 'string' }, out: { type: 'string' }, key: { type: 'string' }, kind: { type: 'string' }, lane: { type: 'string' },
      mode: { type: 'string' }, base: { type: 'string' }, cwd: { type: 'string' }, 'grade-file': { type: 'string' },
      'verdict-file': { type: 'string' }, 'stopped-at': { type: 'string' }, now: { type: 'string' },
    });
    required(v, 'run-dir', 'out', 'key', 'kind', 'lane', 'mode', 'base');
    if (!['ship', 'fix'].includes(v.kind)) throw new UsageError('--kind must be ship or fix');
    if (!LANES.includes(v.lane)) throw new UsageError(`--lane must be one of ${LANES.join(', ')}`);
    if (!['auto', 'interactive'].includes(v.mode)) throw new UsageError('--mode must be auto or interactive');
    const now = nowOption(v.now);
    const cwd = v.cwd ?? process.cwd();
    const out = path.resolve(cwd, v.out);
    // run.json is committed with the change, so it belongs inside the repository being recorded.
    // No component between --cwd and --out may be a symlink: a link out of the repo would write outside it,
    // and a link to another directory inside the repo would rewrite that directory's run.json and leave
    // `git add` refusing a path beyond a symbolic link. So the real path of --out must be the real path of
    // --cwd plus the relative path as given.
    const absCwd = path.resolve(cwd);
    const realOut = realTarget(out);
    const realCwd = realTarget(absCwd);
    if (!isInside(absCwd, out) || realOut === null || realCwd === null || !isInside(realCwd, realOut)) throw new UsageError('--out must be inside --cwd');
    refuseSymlink(out);
    if (realOut !== path.join(realCwd, path.relative(absCwd, out))) throw new UsageError('--out must be inside --cwd and reached without a symlinked directory');
    const stages = readStages(v['run-dir']);
    const runId = process.env.GITHUB_RUN_ID ? defaultRun() : path.basename(v['run-dir']);
    // A retry of the same run replaces its entry (appendRun), so it must not count itself as an earlier run.
    const recorded = readRunFile(out).runs;
    const earlier = sameRun(recorded.at(-1), { runId, kind: v.kind }) ? recorded.slice(0, -1) : recorded;
    const run = buildRun({
      key: v.key, kind: v.kind, lane: v.lane, mode: v.mode, runId,
      pluginVersion: readJson(PLUGIN_JSON).version,
      sessionEffort: process.env.ISSUE_PIPELINE_EFFORT || 'default',
      stages, now,
      usage: loadUsage(v['run-dir'], { from: stageTimings(stages, now)[0]?.startedAt, to: now.toISOString() }),
      grade: readVerdictFile(v['grade-file']),
      fixRunsBefore: earlier.filter((r) => r.kind === 'fix').length,
      reviewVerdict: readVerdictFile(v['verdict-file']),
      stoppedAt: v['stopped-at'] ?? null,
      size: { ...diffSize(cwd, v.base), testFiles: changedTestFiles(cwd, v.base).length },
    });
    return { file: out, summary: summaryLine(appendRun(out, run, { tmpDir: v['run-dir'] })) };
  },
  metrics: (argv) => {
    const v = parse(argv, { repo: { type: 'string', multiple: true }, since: { type: 'string' }, table: { type: 'boolean' } });
    if (v.since !== undefined && !isIsoDate(v.since)) throw new UsageError('--since must be an ISO date');
    const bad = (v.repo ?? []).find((r) => !isRepoSlug(r));
    if (bad !== undefined) throw new UsageError(`--repo must be owner/name, got ${JSON.stringify(bad)}`);
    const repos = v.repo?.length ? v.repo : [currentRepo()];
    const results = repos.map((repo) => ({ repo, since: v.since ?? null, ...aggregate(collectRows(repo, { since: v.since })) }));
    return v.table ? results.map((r) => formatTable(r.repo, r)).join('\n\n') : { repos: results };
  },
  'run-summary': (argv) => {
    const v = parse(argv, { file: { type: 'string' } });
    required(v, 'file');
    return { summary: existsSync(v.file) ? summaryLine(readRunFile(v.file)) : null };
  },
  hydrate: async (argv) => {
    const v = parse(argv, { 'issue-file': { type: 'string' }, 'config-file': { type: 'string' }, out: { type: 'string' }, repo: { type: 'string' } });
    required(v, 'issue-file', 'config-file', 'out');
    const issue = readJson(v['issue-file']);
    const repo = v.repo ?? String(issue.url ?? '').match(/github\.com\/([^/]+\/[^/]+)\/issues\//)?.[1];
    if (!repo) throw new UsageError('--repo is required when the issue file has no GitHub issue URL');
    return await hydrate({ issue, repo, config: readJson(v['config-file']), outDir: v.out });
  },
  'preview-stop': (argv) => {
    const v = parse(argv, { 'pid-file': { type: 'string' } });
    required(v, 'pid-file');
    return stopPreview({ pidFile: v['pid-file'] });
  },
  worktree: (argv) => {
    const v = parse(argv, {
      'repo-root': { type: 'string' }, key: { type: 'string' }, branch: { type: 'string' },
      base: { type: 'string' }, 'in-place': { type: 'boolean' },
    });
    required(v, 'repo-root', 'key', 'branch', 'base');
    if (v['in-place']) return isolateInPlace({ repoRoot: v['repo-root'], branch: v.branch, base: v.base });
    return createWorktree({ repoRoot: v['repo-root'], path: worktreePath(v['repo-root'], v.key), branch: v.branch, base: v.base });
  },
  'worktree-remove-if-empty': (argv) => {
    const v = parse(argv, { 'repo-root': { type: 'string' }, path: { type: 'string' }, branch: { type: 'string' }, base: { type: 'string' } });
    required(v, 'repo-root', 'path', 'branch', 'base');
    return removeWorktreeIfEmpty({ repoRoot: v['repo-root'], path: v.path, branch: v.branch, base: v.base });
  },
};
