import { jestUnitConfig } from '@ttoss/config';

export default jestUnitConfig({
  globalSetup: '<rootDir>/globalSetup.ts',
  globalTeardown: '<rootDir>/globalTeardown.ts',
  setupFiles: ['<rootDir>/setupTests.ts'],
  // Every dependency is transformed: several ship ES modules only.
  transformIgnorePatterns: [],
});
