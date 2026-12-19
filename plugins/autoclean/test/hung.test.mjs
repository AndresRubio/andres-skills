import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAsync } from '../skills/autoclean/scripts/lib/proc.mjs';
import { hungScript, untilStarted, goneSoon } from './helpers/hung.mjs';

function setup(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hung-'));
  const script = path.join(dir, 'hung.sh');
  const pidFile = path.join(dir, 'grandchild.pid');
  fs.writeFileSync(script, text(dir, pidFile), { mode: 0o755 });
  return { dir, script, pidFile };
}

test('a hung program killed before it started its grandchild is run again with the next limit', async () => {
  // The first run stalls before it starts the grandchild, the way a busy machine stalls a new process.
  const { dir, script, pidFile } = setup((at, pidFile) => {
    const marker = JSON.stringify(path.join(at, 'first-run'));
    return `#!/bin/sh\nif [ ! -e ${marker} ]; then : > ${marker}; sleep 30; fi\n${hungScript(pidFile).replace('#!/bin/sh\n', '')}`;
  });
  const tried = [];
  const started = await untilStarted(
    pidFile,
    async (limit) => {
      tried.push(limit);
      const res = await runAsync(script, [], { cwd: dir, timeoutMs: limit });
      assert.equal(res.timedOut, true);
    },
    { limits: [500, 3000, 12000] },
  );
  assert.equal(tried[0], 500);
  assert.ok(tried.length >= 2, `tried ${tried.join(', ')}`);
  assert.equal(started.limitMs, tried.at(-1));
  assert.equal(await goneSoon(started.pid), true, 'the grandchild is still running');
});

test('a hung program that never starts its grandchild fails, naming the longest limit tried', async () => {
  const { dir, script, pidFile } = setup(() => '#!/bin/sh\nsleep 30\n');
  await assert.rejects(
    untilStarted(pidFile, (limit) => runAsync(script, [], { cwd: dir, timeoutMs: limit }), { limits: [200, 400] }),
    /never wrote .*grandchild\.pid, even with a limit of 400 ms/,
  );
});
