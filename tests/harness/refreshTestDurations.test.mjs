import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  MIN_RUNS,
  REFRESH_BRANCH,
  refreshTestDurations,
} from '../../.github/scripts/refreshTestDurations.mjs';
import { readYaml } from './prWorkflow.mjs';

const RUNS =
  'repos/o/r/actions/workflows/pr.yml/runs?event=merge_group&status=completed&per_page=50';
const OPEN_PULLS = `repos/o/r/pulls?head=o:${REFRESH_BRANCH}&state=open`;

const shardJobs = ({ count, conclusion = 'success' }) => {
  return Array.from({ length: count }, (_, index) => {
    return { name: `Server Tests (${index + 1}/${count})`, conclusion };
  });
};

const shardArtifacts = ({ count, expired = false }) => {
  return Array.from({ length: count }, (_, index) => {
    return { name: `coverage-shard-${index + 1}`, expired };
  });
};

/** One shard's Jest report: each file ran for `seconds`. */
const report = ({ files }) => {
  let clock = 0;
  return {
    testResults: Object.entries(files).map(([name, seconds]) => {
      const startTime = clock;
      clock += seconds * 1000;
      return {
        name: `/home/runner/work/e/e/packages/server/${name}`,
        startTime,
        endTime: clock,
        assertionResults: [{ duration: seconds * 1000 }],
      };
    }),
  };
};

// Shards of one median, so no runner's speed rescales them.
const SHARD_FILES = [
  { 'tests/a.test.ts': 2, 'tests/b.test.ts': 6 },
  { 'tests/c.test.ts': 3, 'tests/d.test.ts': 5 },
];

/**
 * A GitHub whose runs each hold a pair of shard jobs and their reports, unless
 * `jobs` or `artifacts` say otherwise for a run id.
 */
const github = ({ runs, jobs = {}, artifacts = {}, openPulls = [] }) => {
  const calls = { posts: [], downloads: [], git: [] };
  const responses = {
    [RUNS]: { workflow_runs: runs },
    [OPEN_PULLS]: openPulls,
  };
  for (const { id } of runs) {
    responses[`repos/o/r/actions/runs/${id}/jobs?filter=latest&per_page=100`] =
      { jobs: jobs[id] ?? shardJobs({ count: 2 }) };
    responses[`repos/o/r/actions/runs/${id}/artifacts?per_page=100`] = {
      artifacts: artifacts[id] ?? shardArtifacts({ count: 2 }),
    };
  }
  const api = ({ path: apiPath, method = 'GET', fields }) => {
    if (method === 'POST') {
      calls.posts.push({ path: apiPath, fields });
      return { html_url: 'https://github.com/o/r/pull/9' };
    }
    if (!(apiPath in responses)) {
      throw new Error(`unexpected gh call: ${apiPath}`);
    }
    return responses[apiPath];
  };
  const download = ({ runId, dir }) => {
    calls.downloads.push(runId);
    for (const [index, files] of SHARD_FILES.entries()) {
      const shard = path.join(dir, `coverage-shard-${index + 1}`);
      fs.mkdirSync(path.join(shard, 'dumps'), { recursive: true });
      fs.writeFileSync(
        path.join(shard, 'test-report.json'),
        JSON.stringify(report({ files }))
      );
    }
  };
  const git = (args) => {
    calls.git.push(args);
    return '';
  };
  return { api, download, git, calls };
};

const green = (ids) => {
  return ids.map((id) => {
    return { id, conclusion: 'success' };
  });
};

const refresh = ({ fakes, current = '{}\n' }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durations-'));
  const file = path.join(dir, 'testDurations.json');
  fs.writeFileSync(file, current);
  const result = refreshTestDurations({
    ...fakes,
    repo: 'o/r',
    file,
    dir: path.join(dir, 'runs'),
  });
  return { result, written: fs.readFileSync(file, 'utf8') };
};

const REFRESHED = `${JSON.stringify(
  {
    'tests/a.test.ts': 2,
    'tests/b.test.ts': 6,
    'tests/c.test.ts': 3,
    'tests/d.test.ts': 5,
  },
  null,
  2
)}\n`;

describe('refreshTestDurations, on what it reads', () => {
  test('weighs each file by the reports of the latest green runs', () => {
    const fakes = github({ runs: green([7, 6, 5]) });
    const { result, written } = refresh({ fakes });
    assert.equal(result.outcome, 'opened');
    assert.deepEqual(fakes.calls.downloads, [7, 6, 5]);
    assert.equal(written, REFRESHED);
  });

  test('reads no run that failed, skipped a shard or lost its reports', () => {
    const fakes = github({
      runs: [{ id: 9, conclusion: 'failure' }, ...green([8, 7, 6, 5, 4, 3])],
      // Server tests skipped: no shard job ran.
      jobs: { 8: [{ name: 'Server Tests', conclusion: 'skipped' }] },
      artifacts: {
        7: shardArtifacts({ count: 2, expired: true }),
        6: shardArtifacts({ count: 1 }),
      },
    });
    refresh({ fakes });
    assert.deepEqual(fakes.calls.downloads, [5, 4, 3]);
  });

  test(`writes nothing from fewer than ${MIN_RUNS} green runs`, () => {
    const fakes = github({ runs: green([2, 1]) });
    const { result, written } = refresh({ fakes });
    assert.equal(result.outcome, 'too-few-runs');
    assert.equal(written, '{}\n');
    assert.deepEqual(fakes.calls.downloads, []);
    assert.deepEqual(fakes.calls.git, []);
  });
});

describe('refreshTestDurations, on what it writes', () => {
  test('opens a pull request from its branch when the file changes', () => {
    const fakes = github({ runs: green([3, 2, 1]) });
    refresh({ fakes });
    assert.deepEqual(
      fakes.calls.git.map((args) => {
        return args[0] === '-c' ? args[4] : args[0];
      }),
      ['switch', 'add', 'commit', 'push']
    );
    assert.ok(fakes.calls.git.at(-1).includes('--force'));
    assert.equal(fakes.calls.posts.length, 1);
    assert.deepEqual(fakes.calls.posts[0].path, 'repos/o/r/pulls');
    assert.equal(fakes.calls.posts[0].fields.head, REFRESH_BRANCH);
    assert.equal(fakes.calls.posts[0].fields.base, 'main');
    assert.match(fakes.calls.posts[0].fields.title, /^ci\(server\): /);
  });

  test('updates the open pull request instead of opening another', () => {
    const fakes = github({
      runs: green([3, 2, 1]),
      openPulls: [{ html_url: 'https://github.com/o/r/pull/8' }],
    });
    const { result } = refresh({ fakes });
    assert.equal(result.outcome, 'updated');
    assert.deepEqual(fakes.calls.posts, []);
    assert.ok(fakes.calls.git.at(-1).includes('--force'));
  });

  test('commits and opens nothing when the file is unchanged', () => {
    const fakes = github({ runs: green([3, 2, 1]) });
    const { result } = refresh({ fakes, current: REFRESHED });
    assert.equal(result.outcome, 'unchanged');
    assert.deepEqual(fakes.calls.git, []);
    assert.deepEqual(fakes.calls.posts, []);
  });
});

describe('the scheduled refresh job', () => {
  const job = readYaml({ file: '.github/workflows/test-durations.yml' }).jobs[
    'test-durations'
  ];

  test('runs the script with the permissions it reads and writes with', () => {
    assert.deepEqual(job.permissions, {
      actions: 'read',
      contents: 'write',
      'pull-requests': 'write',
    });
    const step = job.steps.find(({ run }) => {
      return run === 'node .github/scripts/refreshTestDurations.mjs';
    });
    assert.ok(step);
    assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
  });

  test('reads the runs of the server shards that pr.yml uploads', () => {
    const shards = readYaml({ file: '.github/workflows/pr.yml' }).jobs[
      'server-tests'
    ];
    assert.match(shards.name, /^Server Tests \(\$\{\{ matrix\.shard \}\}\//);
    const upload = shards.steps.find(({ uses }) => {
      return uses?.startsWith('actions/upload-artifact@');
    });
    assert.equal(upload.with.name, 'coverage-shard-${{ matrix.shard }}');
    assert.match(
      upload.with.path,
      /^packages\/server\/tests\/unit\/coverage\/test-report\.json$/m
    );
  });
});
