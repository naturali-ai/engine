import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  finalCheckName,
  MERGE_REQUESTED,
  PR,
  startedJobs,
} from './prWorkflow.mjs';

/**
 * A pull request runs the suite once its merge is requested, and a push before
 * that runs nothing. GitHub counts a skipped job as passing, so a run that
 * tested nothing must not report the check the branch rule requires.
 */

const REQUIRED_CHECK = 'All Checks Passed';
const NOT_REQUESTED = {
  ...MERGE_REQUESTED,
  event: { pull_request: { auto_merge: null } },
};

const FILES = [
  'packages/server/src/server.ts',
  'packages/postgresdb/src/models/Agent.ts',
];

// Website Build runs only when nothing but Markdown changed; the queue's
// `code` is always true, so there Build and Test builds the site instead.
const DOCS_ONLY = ['packages/website/docs/modules/agents.md'];
const PR_ONLY = ['website-build'];

describe('the suite of a pull request', () => {
  test('starts no job on a push before the merge is requested', () => {
    assert.deepEqual(startedJobs({ files: FILES, github: NOT_REQUESTED }), [
      'all-checks',
    ]);
  });

  test('starts every job once the merge is requested, on a re-run and in the queue', () => {
    for (const [where, github] of Object.entries({
      requested: MERGE_REQUESTED,
      rerun: { ...NOT_REQUESTED, run_attempt: 2 },
      queue: { event_name: 'merge_group', event: {}, run_attempt: 1 },
    })) {
      const started = new Set([
        ...startedJobs({ files: FILES, github }),
        ...startedJobs({ files: DOCS_ONLY, github }),
      ]);
      assert.deepEqual(
        Object.keys(PR.jobs).filter((id) => started.has(id)),
        Object.keys(PR.jobs).filter(
          (id) => where !== 'queue' || !PR_ONLY.includes(id)
        ),
        where
      );
    }
  });

  test('runs on each push and on the request itself', () => {
    assert.deepEqual([...PR.on.pull_request.types].sort(), [
      'auto_merge_enabled',
      'opened',
      'reopened',
      'synchronize',
    ]);
  });
});

describe('the last check', () => {
  test('is not the required one when nothing ran', () => {
    assert.notEqual(finalCheckName({ result: 'skipped' }), REQUIRED_CHECK);
  });

  test('is the required one however else the run went', () => {
    for (const result of ['success', 'failure', 'cancelled']) {
      assert.equal(finalCheckName({ result }), REQUIRED_CHECK, result);
    }
  });
});
