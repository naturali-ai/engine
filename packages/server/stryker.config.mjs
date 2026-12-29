import { targetFromEnv } from './scripts/mutation.mjs';
import { database, light } from './tests/unit/jest.config.ts';

const target = targetFromEnv();

/**
 * Mutation testing over the policy, matching and file-path lib. Runs on
 * demand, never in CI: `pnpm mutation` runs it once per module of
 * `scripts/mutation.mjs`. Only lib tests run: a REST test crosses IAM on every
 * request, so it would cover every mutant here.
 *
 * @type {import('@stryker-mutator/api/core').PartialStrykerOptions}
 */
export default {
  // pnpm's layout hides plugins from Stryker's own discovery.
  plugins: ['@stryker-mutator/jest-runner'],
  testRunner: 'jest',
  jest: {
    projectType: 'custom',
    configFile: 'tests/unit/jest.config.ts',
    config: {
      ...{ database, light }[target.setup],
      // Stryker's own `testMatch` picks the files, which a project's would hide.
      projects: [],
      testMatch: target.testMatch,
      // The CI shard sequencer refuses a path outside `/packages/server/`.
      testSequencer: '@jest/test-sequencer',
    },
    // `roots` keeps `src/` out of Jest's module map, so it cannot relate them.
    enableFindRelatedTests: false,
  },
  mutate: target.mutate,
  // Tests read sibling packages and the repository root by relative path,
  // which no sandbox copy keeps; Stryker restores the sources when it ends.
  inPlace: true,
  // Babel strips types without checking them; in place, this would edit every file.
  disableTypeChecks: false,
  ignorePatterns: ['dist', 'coverage', 'reports', '.turbo'],
  coverageAnalysis: 'perTest',
  // A worker's first mutant loads its test files; a database one clones a database.
  timeoutMS: 180_000,
  concurrency: 4,
  reporters: ['clear-text', 'progress', 'html', 'json'],
  jsonReporter: { fileName: target.jsonReport },
  htmlReporter: { fileName: target.htmlReport },
  incremental: true,
  incrementalFile: target.incrementalFile,
};
