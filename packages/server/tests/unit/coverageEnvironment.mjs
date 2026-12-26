// The Node environment, which writes a test file's coverage counters to
// `COVERAGE_DUMP_DIR` when the variable is set, in place of handing Jest the map.
import { TestEnvironment } from 'jest-environment-node';

import { writeCoverageDump } from '../../../../.github/scripts/coverageDump.mjs';

export default class CoverageEnvironment extends TestEnvironment {
  // After every `afterAll` and before Jest copies the map to its parent.
  handleTestEvent(event) {
    if (event.name !== 'run_finish') return;
    const dir = process.env.COVERAGE_DUMP_DIR;
    const coverage = this.global.__coverage__;
    if (!dir || !coverage) return;
    writeCoverageDump({ dir, coverage });
    this.global.__coverage__ = undefined;
  }
}
