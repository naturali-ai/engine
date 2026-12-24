import { jestUnitConfig } from '@ttoss/config';

export default jestUnitConfig({
  // pdf.ts uses unpdf (ESM-only dynamic imports) that can't run in Jest's CJS VM context.
  // extractPdfPages is mocked in integration tests; exclude pdf.ts from coverage collection.
  collectCoverageFrom: [
    '<rootDir>/../../src/**/*.{ts,tsx,js,jsx}',
    '!<rootDir>/../../src/**/*.d',
    '!<rootDir>/../../src/lib/pdf.ts',
  ],
  coverageThreshold: {
    global: {
      branches: 90,
      functions: 100,
      lines: 98,
      statements: 97,
    },
    './src/**/*.ts': {
      branches: 75,
      lines: 75,
      statements: 75,
    },
  },
  // Postgres and spawned processes keep the real clock; a test that needs a
  // fake one installs it.
  fakeTimers: { enableGlobally: false },
  maxWorkers: 4,
  // V8 collects a worker's heap lazily and coverage counters accumulate in it;
  // past this it restarts, so four workers never starve the CI runner.
  workerIdleMemoryLimit: '1GB',
  // One PostgreSQL for the whole run, with a pre-built schema every test file
  // clones. See `testDatabase.ts`.
  globalSetup: '<rootDir>/globalSetup.ts',
  globalTeardown: '<rootDir>/globalTeardown.ts',
  // CI's `--shard` split, balanced by recorded file duration.
  testSequencer: '<rootDir>/durationSequencer.mjs',
  setupFiles: ['<rootDir>/setupTests.ts'],
  setupFilesAfterEnv: ['<rootDir>/setupTestsAfterEnv.ts'],
  // Every dependency is transformed: several ship ES modules only.
  transformIgnorePatterns: [],
});
