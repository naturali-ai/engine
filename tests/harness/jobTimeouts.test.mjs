import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

/**
 * A job without `timeout-minutes` runs for up to six hours when it hangs, and
 * a hung release job holds every release behind it for as long.
 */

const ROOT = new URL('../..', import.meta.url).pathname;

const jobsOf = ({ workflow }) => {
  const text = readFileSync(`${ROOT}.github/workflows/${workflow}`, 'utf-8');
  const [, jobsText] = text.split(/\njobs:\n/);
  const starts = [...jobsText.matchAll(/^ {2}["']?([\w-]+)["']?\s*:/gm)];

  return starts.map((match, index) => {
    return {
      id: match[1],
      block: jobsText.slice(match.index, starts[index + 1]?.index),
    };
  });
};

describe('job timeouts', () => {
  const workflows = globSync('*.{yml,yaml}', {
    cwd: `${ROOT}.github/workflows`,
  });

  for (const workflow of workflows) {
    test(`every job of ${workflow} states its timeout`, () => {
      const jobs = jobsOf({ workflow });
      assert.ok(jobs.length > 0);

      const missing = jobs
        .filter(({ block }) => {
          return !/^ {4}timeout-minutes: [1-9]\d*$/m.test(block);
        })
        .map(({ id }) => {
          return id;
        });

      assert.deepEqual(missing, []);
    });
  }
});
