import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

/**
 * `All Checks Passed` is the only check `main` requires, and it accepts a
 * skipped job. A job it does not wait on can fail, skip every job that needs
 * it, and leave the required check green.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const PR_WORKFLOW = readFileSync(`${ROOT}.github/workflows/pr.yml`, 'utf-8');

const [, jobsText] = PR_WORKFLOW.split(/\njobs:\n/);
const jobs = [...jobsText.matchAll(/^ {2}["']?([\w-]+)["']?\s*:/gm)]
  .map((match) => {
    return match[1];
  })
  .filter((job) => {
    return job !== 'all-checks';
  });

const allChecks = jobsText.slice(jobsText.search(/^ {2}all-checks:$/m));
const needs = [...allChecks.matchAll(/^ {6}- ([\w-]+)$/gm)].map((match) => {
  return match[1];
});
const script = allChecks.split(/\n {8}run: \|\n/)[1];

/** The exit code of the check when each job ended with `resultOf(job)`. */
const runCheck = ({ resultOf }) => {
  const source = script.replace(
    /\$\{\{ needs\.([\w-]+)\.result \}\}/g,
    (_, job) => {
      return resultOf(job);
    }
  );
  return spawnSync('bash', ['-e', '-c', source]).status;
};

describe('All Checks Passed', () => {
  test('waits on every other job of pr.yml', () => {
    assert.ok(jobs.length > 0);
    assert.deepEqual([...needs].sort(), [...jobs].sort());
  });

  test('runs whatever the other jobs ended with', () => {
    assert.match(allChecks, /^ {4}if: always\(\)$/m);
  });

  test('fails when any one job failed or was cancelled', () => {
    for (const failed of jobs) {
      for (const result of ['failure', 'cancelled']) {
        const status = runCheck({
          resultOf: (job) => {
            return job === failed ? result : 'skipped';
          },
        });
        assert.equal(status, 1, `${failed}: ${result}`);
      }
    }
  });

  test('passes when the jobs succeeded or were skipped', () => {
    for (const result of ['success', 'skipped']) {
      const status = runCheck({
        resultOf: (job) => {
          return job === 'changes' ? 'success' : result;
        },
      });
      assert.equal(status, 0, result);
    }
  });
});
