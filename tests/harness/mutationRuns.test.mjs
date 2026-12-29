import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, test } from 'node:test';

import {
  MUTATION_TARGETS,
  mutationTarget,
  summarize,
} from '../../packages/server/scripts/mutation.mjs';
import { lightTestFiles } from '../../packages/server/tests/unit/lightProject.mjs';

/**
 * `pnpm mutation` runs Stryker once per mutated module, against only the lib
 * tests that cover it. A module whose tests are all light runs with the
 * `light` setup, since a database test file clones a database per mutant.
 */

const SERVER = new URL('../../packages/server/', import.meta.url).pathname;

const testFilesOf = (module) => {
  return MUTATION_TARGETS[module].map((name) => {
    return `${SERVER}tests/unit/tests/lib/${name}.test.ts`;
  });
};

/** The Jest config Stryker runs `module` with. */
const strykerJest = async (module) => {
  const previous = process.env.MUTATION_MODULE;
  process.env.MUTATION_MODULE = module;
  try {
    const { default: config } = await import(
      `../../packages/server/stryker.config.mjs?module=${module}`
    );
    return config.jest.config;
  } finally {
    if (previous === undefined) delete process.env.MUTATION_MODULE;
    else process.env.MUTATION_MODULE = previous;
  }
};

/** What lightTestFiles() says the run of `module` needs. */
const expectedSetup = (args) => {
  return testFilesOf(args.module).every((file) => {
    return args.light.has(file);
  })
    ? 'light'
    : 'database';
};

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

describe('the setup of a mutation run', () => {
  test('a module whose every test is light runs without a database', () => {
    const light = new Set(lightTestFiles());
    const setups = Object.keys(MUTATION_TARGETS).map((module) => {
      const expected = expectedSetup({ module, light });
      assert.equal(mutationTarget({ module }).setup, expected, module);
      return expected;
    });
    assert.deepEqual(new Set(setups), new Set(['light', 'database']));
  });

  test('Stryker runs each target with the setup it names', async () => {
    for (const module of Object.keys(MUTATION_TARGETS)) {
      const config = await strykerJest(module);
      if (mutationTarget({ module }).setup === 'light') {
        assert.equal(config.globalSetup, undefined, module);
        assert.equal(config.resolver, '<rootDir>/lightResolver.mjs', module);
        assert.deepEqual(config.setupFilesAfterEnv, [
          '<rootDir>/setupEachFile.ts',
        ]);
      } else {
        assert.equal(config.globalSetup, '<rootDir>/globalSetup.ts', module);
        assert.equal(config.resolver, undefined, module);
      }
      assert.deepEqual(config.projects, [], module);
    }
  });
});
