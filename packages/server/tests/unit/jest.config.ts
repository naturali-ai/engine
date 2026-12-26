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
  // A restarted worker loads the whole server again. A warm one settles near
  // 2GB, so four fit the 16GB runner; one past this holds a leak and restarts.
  workerIdleMemoryLimit: '2GB',
  // One PostgreSQL for the whole run, with a pre-built schema every test file
  // clones. See `testDatabase.ts`.
  globalSetup: '<rootDir>/globalSetup.ts',
  globalTeardown: '<rootDir>/globalTeardown.ts',
  // Writes coverage to disk where CI asks for it (`COVERAGE_DUMP_DIR`).
  testEnvironment: '<rootDir>/coverageEnvironment.mjs',
  // CI's `--shard` split, balanced by recorded file duration.
  testSequencer: '<rootDir>/durationSequencer.mjs',
  setupFiles: ['<rootDir>/setupTests.ts'],
  setupFilesAfterEnv: ['<rootDir>/setupTestsAfterEnv.ts'],
  // Every dependency is transformed: several ship ES modules only.
  transformIgnorePatterns: [],
});
