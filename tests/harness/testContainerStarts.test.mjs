import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/**
 * A container started per suite multiplies by the Jest workers, and under CI
 * load testcontainers' reaper lock then fails whole suites. A container is
 * started once per run, in a Jest `globalSetup` its config names, through
 * `STARTER`: testcontainers' own pull ignores the registry's error lines.
 */
const CONTAINER_IMPORT =
  /(?:import\s+(?!type\b)[^;]*?from\s+|import\()\s*'(?:@testcontainers\/[\w-]+|testcontainers)(?:\/[^']*)?'/;
const STARTER = 'packages/postgresdb/tests/unit/testPostgres.ts';
const STARTER_IMPORT =
  /(?:import\s+(?!type\b)[^;]*?from\s+|import\()\s*'[./]*(?:postgresdb\/tests\/unit\/)?testPostgres'/;

const trackedSources = () => {
  return execFileSync('git', ['ls-files', 'packages/*.ts', 'packages/*.mts'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
};

const globalSetupOf = (file) => {
  const config = path.join(path.dirname(file), 'jest.config.ts');
  const source = fs.existsSync(path.join(repoRoot, config))
    ? fs.readFileSync(path.join(repoRoot, config), 'utf8')
    : '';
  const match = source.match(/globalSetup:\s*'<rootDir>\/([^']+)'/);
  return match && path.join(path.dirname(file), match[1]);
};

const importers = (pattern) => {
  return trackedSources().filter((file) => {
    return pattern.test(fs.readFileSync(path.join(repoRoot, file), 'utf8'));
  });
};

describe('test containers', () => {
  test('only the starter imports testcontainers', () => {
    assert.deepEqual(importers(CONTAINER_IMPORT), [STARTER]);
  });

  test('only a jest globalSetup imports the starter', () => {
    const setups = importers(STARTER_IMPORT);

    assert.ok(setups.length > 0, 'no globalSetup imports the starter');
    assert.deepEqual(
      setups.filter((file) => {
        return globalSetupOf(file) !== file;
      }),
      []
    );
  });

  test('the starter reads the pull stream for errors', () => {
    assert.match(
      fs.readFileSync(path.join(repoRoot, STARTER), 'utf8'),
      /await readPullStream\(/
    );
  });
});
