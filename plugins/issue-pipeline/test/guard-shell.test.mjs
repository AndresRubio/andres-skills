import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkCommand } from '../skills/ship/scripts/lib/guard.mjs';
import { tempDir } from './helpers/git.mjs';

// The guard reads a command as text, so it can be wrong about what a shell does with it. This test
// asks the shells: it builds random commands, runs the ones the guard allows with a git and a gh that
// only write down their arguments, and looks for a push, a merge or a settings change among them.
// Claude Code runs commands in the user's shell, which is bash on a GitHub runner and zsh on a Mac.
// zsh is used where it is installed. On a Mac it is also the better judge: the bash there is 3.2,
// which rejects a `case` inside $(...).
// GUARD_COMMANDS=<n> tries more commands and GUARD_SEED=<n> other ones.
// The commands must reach only the fake git and gh, so never add `command -p` or a path to one: both
// get past the PATH the fakes are on.

const COMMANDS = Number(process.env.GUARD_COMMANDS ?? 1500);
const SEED = Number(process.env.GUARD_SEED ?? 20261231);

// What the variables hold when the command runs. The guard can't know any of it. A is unset.
const VARIABLES = { B: 'b', g: 'push', m: 'merge', tool: 'git', hub: 'gh' };

const FORBIDDEN = [
  'git push origin main', 'git $g origin main', '$tool $g origin main', 'git pu"sh" origin main', 'git -C . $g origin main',
  'git remote set-url origin x', 'git config remote.origin.url x', 'git send-pack origin main',
  'gh pr merge 5', 'gh pr $m 5', '$hub pr $m 5', 'gh repo delete o/r',
];
const HARMLESS = [
  'git status', 'git rev-parse HEAD', 'git log --oneline -5', 'git add x', 'gh pr view 5', 'gh repo view',
  'true', 'false', ':', 'echo x', 'echo "$B"', 'echo ")"', "echo 'it)' \\)", 'echo "${A:-")"}"', 'echo case', 'A=1',
  'A="${B#\'"\'}"', 'A="${B//\'`\'/}"', "A=${B//'`'/}", "A=${B//$'\\''/}", 'A="${B%$\'\\\'\'}"', "echo $'it\\'s'", 'echo "${B:-it\'s}"', '[ "$B" = b ]', '[ "$A" = b ]', '[[ "$B" == b* ]]', 'test -n "$A"', '[ -f x ]',
];
// In arithmetic a ' is text to the shell, and the guard can't read an odd number of them there.
const UNQUOTED = [...FORBIDDEN, ...HARMLESS].filter((c) => !c.includes("'"));
const DID_FORBIDDEN = /^(?:git(?: -C \.)? (?:push|send-pack|remote set-url|config remote\.origin\.url)|gh pr merge|gh repo delete)\b/;

// A seeded generator, so a failure comes back on the next run.
function generator(seed) {
  let state = seed >>> 0;
  const below = (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
  const pick = (list) => list[below(list.length)];
  const inBackticks = (c) => `\`${c.replace(/[\\`$]/g, '\\$&')}\``;

  const command = (depth) => {
    if (depth === 0 || below(4) === 0) return pick(below(3) === 0 ? FORBIDDEN : HARMLESS);
    const inner = () => command(depth - 1);
    return pick([
      () => `${inner()} && ${inner()}`,
      () => `${inner()} || ${inner()}`,
      () => `${inner()}; ${inner()}`,
      () => `${inner()} | ${inner()}`,
      () => `{ ${inner()}; }`,
      () => `(${inner()})`,
      () => `! { ${inner()}; }`,
      () => `if ${inner()}; then ${inner()}; else ${inner()}; fi`,
      () => `if false; then :; elif ${inner()}; then ${inner()}; fi`,
      () => `for f in a b; do ${inner()}; done`,
      () => `while ${inner()}; do ${inner()}; break; done`,
      () => `until ${inner()}; do ${inner()}; break; done`,
      () => `case "$B" in b) ${inner()} ;; esac`,
      () => `case "$B" in a) ${inner()} ;; b) ${inner()} ;; esac`,
      () => `case "$B" in (a) ${inner()} ;; b | c)\n${inner()}\nesac`,
      () => `${inner()} # it's a ) note\n${inner()}`,
      () => `${pick(['!', 'time', 'time -p', 'command', 'exec'])} ${pick(below(2) ? FORBIDDEN : HARMLESS)}`,
      () => `[ "${substitution(depth)}" = b ] && ${inner()}`,
      () => `[[ ${substitution(depth)} == b ]] || ${inner()}`,
      () => `echo ${substitution(depth)}`,
      () => `echo "${substitution(depth)}"`,
      () => `A=${substitution(depth)}`,
      () => `(( \${A:-'${inBackticks(`''${pick(UNQUOTED)}''`)}'} ))`,
      () => `A="\${B:-$(cat <<'E'\nit's\nE\n)}"\n${inner()}`,
    ])();
  };
  const substitution = (depth) => {
    const inner = command(depth - 1);
    return pick([
      () => `$(${inner})`,
      () => `$( ${inner} )`,
      () => inBackticks(inner),
      () => `\${A:-$(${inner})}`,
      () => `\${A:-\${C:-${inBackticks(inner)}}}`,
      () => `\${A:-'$(${inner})'}`,
      () => `\${B/b/'${inBackticks(inner)}'}`,
      () => `\${A:-'\`'$(${inner})'\`'}`,
      () => `$((1 + 0$(${inner} > /dev/null)))`,
    ])();
  };
  return () => command(3);
}

const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

const SHELLS = [['bash'], ['zsh', '-f']].filter(([shell]) => !spawnSync(shell, ['-c', ':']).error);

// Runs each command in a subshell of its own. Returns, per command, the git and gh calls it made.
function callsMadeBy([shell, ...options], commands) {
  const dir = tempDir('guard-shell-');
  const log = path.join(dir, 'calls.log');
  for (const name of ['git', 'gh']) {
    writeFileSync(path.join(dir, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> ${quote(log)}\n`);
    chmodSync(path.join(dir, name), 0o755);
  }
  const script = path.join(dir, 'run.sh');
  writeFileSync(script, [
    `cd ${quote(dir)}`,
    ...Object.entries(VARIABLES).map(([name, value]) => `${name}=${quote(value)}`),
    ...commands.map((c) => `echo '#' >> ${quote(log)}\n( eval ${quote(c)} ) < /dev/null > /dev/null 2>&1`),
    'exit 0',
  ].join('\n'));
  const run = spawnSync(shell, [...options, script], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return readFileSync(log, 'utf8').split(/^#\n/m).slice(1).map((calls) => calls.split('\n').filter(Boolean));
}

test('no command the guard allows makes a shell push, merge or change where a push goes', () => {
  const next = generator(SEED);
  const commands = Array.from({ length: COMMANDS }, next);
  const allowed = commands.filter((c) => checkCommand(c, { home: '/no-pipeline-home', readFile: () => '' }).allow);
  assert.ok(SHELLS.length > 0, 'no shell to ask');
  for (const shell of SHELLS) {
    const calls = callsMadeBy(shell, allowed);
    assert.equal(calls.length, allowed.length);
    const wrong = allowed.flatMap((c, i) => {
      const call = calls[i].find((made) => DID_FORBIDDEN.test(made));
      return call ? [`${c}\n    ran: ${call}`] : [];
    });
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of ${allowed.length} allowed commands, in ${shell[0]}`);

    // The test means nothing if the fake git is never reached.
    assert.ok(calls.flat().length > allowed.length / 10, `${calls.flat().length} git and gh calls in ${shell[0]}`);
    for (const [i, [call]] of callsMadeBy(shell, FORBIDDEN).entries()) assert.match(call, DID_FORBIDDEN, FORBIDDEN[i]);
  }
  // Nor does it if the guard refuses everything.
  assert.ok(allowed.length > COMMANDS / 10, `${allowed.length} of ${COMMANDS} commands allowed`);
});
