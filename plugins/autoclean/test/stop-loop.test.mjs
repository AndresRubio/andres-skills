// A stop in the middle of the cleaning loop keeps what the loop found before it. A stop can't be
// taken back within a process, so this scenario has a file of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRepo } from '../skills/autoclean/scripts/lib/run.mjs';
import { requestStop } from '../skills/autoclean/scripts/lib/proc.mjs';
import { loadState } from '../skills/autoclean/scripts/lib/state.mjs';
import { tempRepo } from './helpers/repo.mjs';
import { DATE, REMOVED, autocleanBranches, files, onPath } from './helpers/run-fixture.mjs';

test('a stop during the second cleaner call keeps the first candidate\'s outcome in state', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'autoclean-home-'));
  process.env.AUTOCLEAN_HOME = home;
  process.on('SIGINT', () => requestStop('SIGINT'));
  const repo = tempRepo(files());
  const skipped = { output: { action: 'skipped', reason: 'a plugin loader calls it by name' } };
  // The second cleaner call sends the signal and then waits, the way Ctrl-C lands mid-call.
  const interrupted = { run: `kill -INT ${process.pid}; sleep 30`, output: REMOVED };
  onPath({ script: { cleaner: [skipped, interrupted] } });
  const started = Date.now();
  const res = await runRepo(repo, { date: DATE });
  assert.equal(res.status, 'stopped', res.reason);
  assert.ok(Date.now() - started < 20_000, 'the waiting cleaner was killed');
  const recorded = Object.values(loadState(path.basename(repo)).recorded);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].outcome, 'skipped');
  assert.deepEqual(fs.readdirSync(path.join(home, 'worktrees')), []);
  assert.deepEqual(autocleanBranches(repo), []);
});
