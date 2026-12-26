import path from 'node:path';

import { jestUnitConfig } from '@ttoss/config';

import { lightTestFiles } from './lightProject.mjs';

const base = jestUnitConfig({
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
  // CI's `--shard` split, balanced by recorded file duration.
  testSequencer: '<rootDir>/durationSequencer.mjs',
  // Every dependency is transformed: several ship ES modules only.
  transformIgnorePatterns: [],
});

/** What a project declares for itself; the rest of `base` is the whole run's. */
const shared = {
  clearMocks: base.clearMocks,
  extensionsToTreatAsEsm: base.extensionsToTreatAsEsm,
  fakeTimers: base.fakeTimers,
  moduleDirectories: base.moduleDirectories,
  moduleNameMapper: base.moduleNameMapper,
  roots: base.roots,
  setupFiles: ['<rootDir>/setupTests.ts'],
  // Writes coverage to disk where CI asks for it (`COVERAGE_DUMP_DIR`).
  testEnvironment: '<rootDir>/coverageEnvironment.mjs',
  transform: Object.fromEntries(
    Object.keys(base.transform).map((pattern) => {
      return [pattern, '<rootDir>/transformer.mjs'];
    })
  ),
  transformIgnorePatterns: base.transformIgnorePatterns,
};

const lightFiles = lightTestFiles().map((file) => {
  return path.relative(import.meta.dirname, file);
});

/** The database setup, with no choice of files: `stryker.config.mjs` makes its own. */
export const database = {
  ...shared,
  displayName: 'database',
  // One PostgreSQL for the whole run, with a pre-built schema every test file
  // clones. See `testDatabase.ts`.
  globalSetup: '<rootDir>/globalSetup.ts',
  globalTeardown: '<rootDir>/globalTeardown.ts',
  setupFilesAfterEnv: [
    '<rootDir>/setupEachFile.ts',
    '<rootDir>/setupTestsAfterEnv.ts',
  ],
};

/** Jest finds these files itself, so one the light list misses still runs. */
const databaseProject = {
  ...database,
  testPathIgnorePatterns: [
    '/node_modules/',
    ...lightFiles.map((file) => {
      return `<rootDir>/${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
    }),
  ],
};

const light = {
  ...shared,
  displayName: 'light',
  testMatch: lightFiles.map((file) => {
    return `<rootDir>/${file}`;
  }),
  resolver: '<rootDir>/lightResolver.mjs',
  setupFilesAfterEnv: ['<rootDir>/setupEachFile.ts'],
};

export default { ...base, projects: [databaseProject, light] };
