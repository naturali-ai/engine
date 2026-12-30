import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import {
  jobLabel,
  pullNumberFromQueueRef,
  runQueueGate,
  testedTreeArtifact,
} from '../../.github/scripts/queueTestGate.mjs';

const ROOT = new URL('../..', import.meta.url).pathname;
const PR_WORKFLOW = readFileSync(`${ROOT}.github/workflows/pr.yml`, 'utf-8');

const QUEUE_REF = 'refs/heads/gh-readonly-queue/main/pr-42-0697ec230e7d';

const fakes = (overrides = {}) => {
  const api = {
    'repos/o/r/pulls/42': { head: { sha: 'head' } },
    'repos/o/r/actions/workflows/pr.yml/runs?head_sha=head&event=pull_request&status=success&per_page=20':
      { workflow_runs: overrides.runs ?? [{ id: 1 }] },
    [`repos/o/r/actions/runs/1/artifacts?name=${testedTreeArtifact({ tree: 'queue-tree' })}`]:
      { total_count: overrides.artifacts ?? 1 },
    'repos/o/r/actions/runs/1/jobs?filter=latest&per_page=100': {
      jobs: overrides.jobs ?? [{ name: 'Tests', conclusion: 'success' }],
    },
  };
  const gh = (path) => {
    if (!(path in api)) throw new Error(`unexpected gh call: ${path}`);
    return api[path];
  };
  const git = (args) => {
    assert.deepEqual(args, ['rev-parse', 'HEAD^{tree}']);
    return overrides.tree ?? 'queue-tree';
  };
  return { git, gh, repo: 'o/r', queueRef: overrides.queueRef ?? QUEUE_REF };
};

describe('pullNumberFromQueueRef', () => {
  test('reads the PR number from a merge-queue branch', () => {
    assert.equal(pullNumberFromQueueRef({ ref: QUEUE_REF }), 42);
  });

  test('refuses a branch that is not a merge-queue entry', () => {
    assert.throws(() => {
      return pullNumberFromQueueRef({ ref: 'refs/heads/main' });
    });
  });
});

describe('runQueueGate', () => {
  test('names the jobs a green PR run passed on this exact tree', () => {
    const result = runQueueGate(
      fakes({
        jobs: [
          { name: 'Server Tests (1/4)', conclusion: 'success' },
          { name: 'Server Tests (2/4)', conclusion: 'success' },
          { name: 'Smoke Tests', conclusion: 'success' },
        ],
      })
    );

    assert.deepEqual(result.passed, ['Server Tests', 'Smoke Tests']);
  });

  test('a job that run skipped did not pass', () => {
    // It then runs in the queue when its own condition holds.
    const result = runQueueGate(
      fakes({
        jobs: [
          { name: 'Smoke Tests', conclusion: 'success' },
          { name: 'Previous Release Smoke Tests', conclusion: 'skipped' },
        ],
      })
    );

    assert.deepEqual(result.passed, ['Smoke Tests']);
  });

  test('a matrix job passed only when every one of its jobs did', () => {
    const shards = [
      { name: 'Server Tests (1/4)', conclusion: 'success' },
      { name: 'Server Tests (2/4)', conclusion: 'cancelled' },
    ];

    for (const jobs of [shards, shards.toReversed()]) {
      assert.deepEqual(runQueueGate(fakes({ jobs })).passed, []);
    }
  });

  test('nothing passed when no PR run tested this tree', () => {
    // `main` moved since the PR run, or the queue groups several PRs.
    const result = runQueueGate(fakes({ artifacts: 0 }));

    assert.deepEqual(result.passed, []);
  });

  test('nothing passed when the PR has no successful run', () => {
    const result = runQueueGate(fakes({ runs: [] }));

    assert.deepEqual(result.passed, []);
  });

  test('nothing passed on an error, instead of failing', () => {
    const result = runQueueGate(fakes({ queueRef: 'refs/heads/main' }));

    assert.deepEqual(result.passed, []);
    assert.match(result.reason, /gate error/);
  });
});

/** Jobs cheap enough to run on every queue entry. */
const CHEAP = [
  'docs-lint',
  'build-and-test',
  'release-lockfile',
  'release-changelog',
];

describe('pr.yml wiring', () => {
  const [, jobsText] = PR_WORKFLOW.split(/\njobs:\n/);
  const jobIds = [...jobsText.matchAll(/^ {2}["']?([\w-]+)["']?\s*:/gm)].map(
    (match) => {
      return match[1];
    }
  );

  const jobBlock = (name) => {
    const match = PR_WORKFLOW.match(
      new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|$)`)
    );
    assert.ok(match, `job ${name} not found`);
    return match[1];
  };

  const heavy = jobIds.filter((job) => {
    return !['changes', 'all-checks', ...CHEAP].includes(job);
  });

  test('a PR run records the tree it tests under the name the gate reads', () => {
    const block = jobBlock('changes');
    assert.match(
      block,
      /name: tested-tree-\$\{\{ steps\.tree\.outputs\.tree \}\}/
    );
    assert.equal(testedTreeArtifact({ tree: 'abc' }), 'tested-tree-abc');
  });

  test('the gate runs from the directory a code owner approves', () => {
    assert.match(
      jobBlock('changes'),
      /^ {8}run: node \.github\/scripts\/queueTestGate\.mjs$/m
    );
  });

  test('outside the queue no job passed', () => {
    assert.match(
      jobBlock('changes'),
      /^ {6}passed: \$\{\{ steps\.gate\.outputs\.passed \|\| '\[\]' \}\}$/m
    );
  });

  const passedTerm = (job) => {
    const [, name] = jobBlock(job).match(/^ {4}name: (.+)$/m);
    return `!contains(fromJSON(needs.changes.outputs.passed), '${jobLabel({ name })}')`;
  };

  /** The conditions a job's `if` joins with `&&`. */
  const conditions = (job) => {
    const [, condition] = jobBlock(job).match(/^ {4}if: "(.+)"$/m);
    return condition.split(' && ');
  };

  test('every heavy job runs unless the PR run passed that same job', () => {
    assert.ok(heavy.length > 0);

    for (const job of heavy) {
      const terms = conditions(job).filter((condition) => {
        return condition.includes('outputs.passed');
      });

      assert.deepEqual(terms, [passedTerm(job)], job);
    }
  });

  test('a heavy job that needs another runs on the same conditions', () => {
    // It skips with the job it needs, so it must have passed whenever that did.
    const own = (job) => {
      return conditions(job).filter((condition) => {
        return condition !== passedTerm(job);
      });
    };

    for (const job of heavy) {
      const needed = heavy.filter((other) => {
        return new RegExp(`^ {4}needs: .*\\b${other}\\b`, 'm').test(
          jobBlock(job)
        );
      });

      for (const other of needed) {
        assert.deepEqual(own(job), own(other), `${job} needs ${other}`);
      }
    }
  });

  test('the cheap jobs always run', () => {
    for (const job of CHEAP) {
      assert.doesNotMatch(jobBlock(job), /outputs\.passed/, job);
    }
  });
});
