import { jestUnitConfig } from '@ttoss/config';

export default jestUnitConfig({
  setupFiles: ['<rootDir>/setupTests.ts'],
  setupFilesAfterEnv: ['<rootDir>/setupTestsAfterEnv.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  // Every dependency is transformed: several ship ES modules only.
  transformIgnorePatterns: [],
});
