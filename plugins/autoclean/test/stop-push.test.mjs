// A stop that arrives after the last agent call, while git runs, still keeps the run from
// pushing. A stop can't be taken back within a process, so this scenario has a file of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRepo } from '../skills/autoclean/scripts/lib/run.mjs';
import { requestStop } from '../skills/autoclean/scripts/lib/proc.mjs';
import { git } from '../skills/autoclean/scripts/lib/git.mjs';
import { calls } from './helpers/fake-bin.mjs';
import { tempRepo } from './helpers/repo.mjs';
import { DATE, autocleanBranches, files, onPath } from './helpers/run-fixture.mjs';

// A `git` in front of the real one that sends SIGINT to this process when the run lists the
// commits it is about to push. That command runs after the reviewers and before the push, with
// no turn for the signal handler in between, the same as a Ctrl-C that lands there.
function signallingGit() {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalling-git-'));
  const body = `#!/bin/sh
case " $* " in *" rev-list --reverse "*) kill -INT ${process.pid};; esac
exec ${JSON.stringify(real)} "$@"
`;
  fs.writeFileSync(path.join(dir, 'git'), body, { mode: 0o755 });
  return dir;
}

test('a stop that lands while git lists the commits to push ends the run as stopped, with nothing pushed', async () => {
  process.env.AUTOCLEAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
  process.on('SIGINT', () => requestStop('SIGINT'));
  const repo = tempRepo(files(), { remote: true });
  const bins = onPath();
  process.env.PATH = [signallingGit(), process.env.PATH].join(path.delimiter);
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'stopped', res.reason);
  assert.equal(res.reason, 'stopped by SIGINT');
  assert.equal(git(repo, 'ls-remote', '--heads', 'origin', 'autoclean/*'), '');
  assert.equal(calls(bins.gh, 'gh').find((a) => a[0] === 'pr' && a[1] === 'create'), undefined);
  assert.deepEqual(autocleanBranches(repo), []);
});
