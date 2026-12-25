import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, test } from 'node:test';

import {
  MUTATION_TARGETS,
  mutationTarget,
  summarize,
} from '../../packages/server/scripts/mutation.mjs';

/**
 * `pnpm mutation` runs Stryker once per mutated module, against only the lib
 * tests that cover it: every test file a mutant loads clones a database.
 */

const SERVER = new URL('../../packages/server/', import.meta.url).pathname;

const report = (mutants) => {
  return { files: { 'src/lib/chunking.ts': { mutants } } };
};

describe('pnpm mutation', () => {
  test('each target names a module and lib tests that exist', () => {
    for (const [module, tests] of Object.entries(MUTATION_TARGETS)) {
      assert.ok(existsSync(`${SERVER}src/lib/${module}.ts`), module);
      assert.ok(tests.length > 0, module);
      for (const name of tests) {
        assert.ok(
          existsSync(`${SERVER}tests/unit/tests/lib/${name}.test.ts`),
          `${module}: ${name}`
        );
      }
    }
  });

  test('a run mutates one module against only its own tests', () => {
    const target = mutationTarget({ module: 'chunking' });
    assert.deepEqual(target.mutate, ['src/lib/chunking.ts']);
    assert.deepEqual(target.testMatch, [
      '<rootDir>/tests/lib/chunking.test.ts',
    ]);
  });

  test('a module with no target is refused', () => {
    assert.throws(() => {
      return mutationTarget({ module: undefined });
    }, /pnpm mutation/);
  });

  test('each run writes reports of its own', () => {
    const files = Object.keys(MUTATION_TARGETS).flatMap((module) => {
      const target = mutationTarget({ module });
      return [target.jsonReport, target.htmlReport, target.incrementalFile];
    });
    assert.equal(new Set(files).size, files.length);
  });

  test('a timeout counts as detected, as Stryker scores it', () => {
    const summary = summarize({
      report: report([
        { status: 'Killed' },
        { status: 'Timeout', statusReason: 'Hit limit reached (5/4)' },
        { status: 'Survived' },
        { status: 'NoCoverage' },
        { status: 'CompileError' },
        { status: 'Ignored' },
      ]),
    });
    assert.equal(summary.score, 50);
  });

  test('only a timeout no hit limit explains is unexplained', () => {
    const summary = summarize({
      report: report([
        { status: 'Timeout', statusReason: 'Hit limit reached (5/4)' },
        { status: 'Timeout' },
      ]),
    });
    assert.equal(summary.unexplainedTimeouts, 1);
  });
});
