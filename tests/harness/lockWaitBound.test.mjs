import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const packagesDir = path.join(repoRoot, 'packages');

const LOCK_WAIT_MODULE = 'packages/postgresdb/src/migrations/lockWait.ts';

/**
 * Request writes bound their row-lock waits by what a caller can wait for,
 * not by what a deploy's DDL may hold a table's writers for.
 */
const REQUEST_LOCK_WAITS = [
  'packages/server/src/lib/projectHold.ts',
  'packages/server/src/lib/supervisionDue.ts',
];

const sourcesMatching = (pattern) => {
  return fs
    .readdirSync(packagesDir)
    .flatMap((name) => {
      const src = path.join(packagesDir, name, 'src');
      if (!fs.existsSync(src)) return [];
      return fs
        .readdirSync(src, { recursive: true })
        .filter((entry) => {
          return /\.(?:ts|tsx|mts|cts)$/.test(entry);
        })
        .map((entry) => {
          return path.relative(repoRoot, path.join(src, entry));
        });
    })
    .filter((file) => {
      const source = fs.readFileSync(path.join(repoRoot, file), 'utf-8');
      return pattern.test(stripComments(source));
    })
    .sort();
};

/**
 * Schema DDL waits for a table's lock no longer than one bound, and gives way
 * on `lock_not_available` through one check: both live in `lockWait.ts`.
 */
describe('DDL lock-wait bound', () => {
  test(`only ${LOCK_WAIT_MODULE} and the request lock waits name lock_timeout`, () => {
    assert.deepEqual(
      sourcesMatching(/lock_timeout/),
      [LOCK_WAIT_MODULE, ...REQUEST_LOCK_WAITS].sort()
    );
  });

  test(`only ${LOCK_WAIT_MODULE} names lock_not_available (55P03)`, () => {
    assert.deepEqual(sourcesMatching(/55P03/), [LOCK_WAIT_MODULE]);
  });
});
