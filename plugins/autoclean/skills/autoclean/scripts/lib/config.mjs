import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_TEST_PATHS = ['tests/**', 'test/**', '**/__tests__/**', '**/test_*.py', '**/*_test.py', '**/conftest.py', '**/*.test.*', '**/*.spec.*'];

export const DEFAULT_DECORATORS = ['@app.*', '@router.*', '@*.get', '@*.post', '@*.put', '@*.patch', '@*.delete', '@*.route', '@*.exception_handler', '@*.middleware', '@*.on_event', '@pytest.*', '@given', '@when', '@then', '@parsers.*', '@*.command', '@*.group', '@*.callback'];

const DEFAULT_MAX_REMOVALS = 10;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
}

function detectCheck(repoDir) {
  if (fs.existsSync(path.join(repoDir, 'scripts', 'check.sh'))) return 'scripts/check.sh';
  const scripts = readJson(path.join(repoDir, 'package.json'))?.scripts ?? {};
  if (scripts.check) return 'npm run check';
  if (scripts.test) return 'npm test';
  return 'uv run pytest';
}

function detectSetup(repoDir) {
  if (fs.existsSync(path.join(repoDir, 'package-lock.json'))) return 'npm ci';
  if (fs.existsSync(path.join(repoDir, 'uv.lock'))) return 'uv sync';
  return null;
}

export function loadConfig(repoDir) {
  const file = readJson(path.join(repoDir, '.claude', 'autoclean.json'));
  const own = file ?? {};
  return {
    check: own.check ?? detectCheck(repoDir),
    setup: 'setup' in own ? own.setup : detectSetup(repoDir),
    testPaths: own.testPaths ?? DEFAULT_TEST_PATHS,
    ignore: own.ignore ?? [],
    decorators: [...DEFAULT_DECORATORS, ...(own.decorators ?? [])],
    maxRemovals: own.maxRemovals ?? DEFAULT_MAX_REMOVALS,
    optedIn: file !== null,
  };
}

export function isTestPath(file, testPaths) {
  return testPaths.some((pattern) => path.matchesGlob(file, pattern));
}
