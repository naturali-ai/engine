import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

/**
 * The merge queue's run of `pr.yml` on a commit is the one proof that commit
 * is tested. `main.yml` checks that the run exists and publishes; it defines
 * no check of its own, so the checks have one definition and a release ships
 * only what the queue proved.
 *
 * The workflow is read as parsed YAML, and what may hold is listed: a key
 * nothing here lists fails, however it is spelled.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const { load } = createRequire(join(ROOT, 'packages/server/package.json'))(
  'js-yaml'
);
const workflow = (file) => {
  return load(readFileSync(`${ROOT}.github/workflows/${file}`, 'utf-8'));
};
const MAIN = workflow('main.yml');
const PR = workflow('pr.yml');
const SHA = 'a'.repeat(40);
const CHECKOUT = 'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803';

const [PROOF_STEP] = MAIN.jobs['queue-proof'].steps;

const TAG_JOB = {
  name: 'Push Release Tag',
  'runs-on': 'ubuntu-latest',
  'timeout-minutes': 10,
  needs: 'queue-proof',
  permissions: { contents: 'write' },
  steps: [
    { uses: CHECKOUT },
    {
      name: 'Read version from lerna.json',
      id: 'version',
      run: `echo "version=$(node -e "console.log(require('./lerna.json').version)")" >> "$GITHUB_OUTPUT"`,
    },
    {
      name: 'Push tag',
      run: [
        'git tag "v${{ steps.version.outputs.version }}"',
        'git push origin "v${{ steps.version.outputs.version }}"',
        '',
      ].join('\n'),
    },
  ],
  outputs: { version: '${{ steps.version.outputs.version }}' },
};

const run = (conclusion) => {
  return { status: 'completed', conclusion };
};

/**
 * Runs the proof step with a `gh` that answers each call with the next of
 * `answers` (the runs the API lists, `fail` for an API error, or `raw:<text>`
 * for output that is no count; the last one repeats), filtered by the step's
 * own `--jq`, and a `sleep` that returns at once.
 */
const runProof = ({ answers }) => {
  const bin = mkdtempSync(join(tmpdir(), 'queue-proof-'));
  const calls = join(bin, 'calls');
  writeFileSync(calls, '');
  for (const [index, answer] of answers.entries()) {
    writeFileSync(
      join(bin, `answer-${index}`),
      typeof answer === 'string'
        ? answer
        : JSON.stringify({ total_count: answer.length, workflow_runs: answer })
    );
  }
  writeFileSync(
    join(bin, 'gh'),
    [
      '#!/bin/bash',
      `echo "$*" >> "${calls}"`,
      `n=$(($(wc -l < "${calls}") - 1))`,
      `[ "$n" -ge ${answers.length} ] && n=${answers.length - 1}`,
      `answer=$(cat "${bin}/answer-$n")`,
      '[ "$answer" = fail ] && exit 1',
      '[ "${answer#raw:}" != "$answer" ] && echo "${answer#raw:}" && exit 0',
      '[ "$1" = api ] && [ "$3" = --jq ] && [ "$#" = 4 ] || exit 2',
      'echo "$answer" | jq -r "$4"',
    ].join('\n')
  );
  writeFileSync(join(bin, 'sleep'), '#!/bin/bash\nexit 0\n');
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'sleep'), 0o755);

  const { status } = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', '-c', PROOF_STEP.run],
    {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: SHA,
      },
    }
  );

  return { status, calls: readFileSync(calls, 'utf-8').trim().split('\n') };
};

describe('the queue proof', () => {
  test('passes on a successful merge-queue run of pr.yml for this commit', () => {
    const { status, calls } = runProof({ answers: [[run('success')]] });

    assert.equal(status, 0);
    assert.equal(calls.length, 1);

    const [, url] = calls[0].split(' ');
    const [path, query] = url.split('?');
    assert.equal(path, 'repos/o/r/actions/workflows/pr.yml/runs');
    assert.deepEqual(
      [...new URLSearchParams(query)].filter(([key]) => {
        return key !== 'per_page';
      }),
      [
        ['head_sha', SHA],
        ['event', 'merge_group'],
      ]
    );
  });

  test('passes when one of several runs on the commit succeeded', () => {
    const answers = [[run('failure'), run('success')]];

    assert.equal(runProof({ answers }).status, 0);
  });

  test('fails when no run on the commit succeeded', () => {
    for (const conclusion of [
      'failure',
      'cancelled',
      'skipped',
      'neutral',
      'timed_out',
      'action_required',
      'startup_failure',
      'stale',
      null,
    ]) {
      const { status } = runProof({ answers: [[run(conclusion)]] });

      assert.notEqual(status, 0, `${conclusion}`);
    }
    for (const runs of [[], [{ status: 'in_progress', conclusion: null }]]) {
      assert.notEqual(runProof({ answers: [runs] }).status, 0);
    }
  });

  test('asks the same question on every attempt', () => {
    const { calls } = runProof({ answers: [[]] });

    assert.ok(calls.length > 1, 'asks again before giving up');
    assert.deepEqual(new Set(calls).size, 1);
  });

  test('asks again after an API error, then passes', () => {
    const { status, calls } = runProof({
      answers: ['fail', 'fail', [run('success')]],
    });

    assert.equal(status, 0);
    assert.equal(calls.length, 3);
  });

  test('fails when the API never answers, or answers no count', () => {
    for (const answer of ['fail', 'raw:', 'raw:abc', 'raw:-1', 'raw:null']) {
      assert.notEqual(runProof({ answers: [answer] }).status, 0, answer);
    }
  });
});

describe('main.yml wiring', () => {
  test('main.yml proves, tags and publishes, and runs no check', () => {
    assert.deepEqual(Object.keys(MAIN), ['name', 'on', 'concurrency', 'jobs']);
    assert.deepEqual(Object.keys(MAIN.jobs), [
      'queue-proof',
      'push-release-tag',
      'build-release',
      'release',
      'publish-docker',
      'warm-caches',
    ]);
  });

  test('the proof job is the proof step, on a release commit', () => {
    const { run: script, ...step } = PROOF_STEP;

    assert.equal(typeof script, 'string');
    assert.deepEqual(
      { ...MAIN.jobs['queue-proof'], steps: [step] },
      {
        name: 'Queue Proof',
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': 10,
        if: "startsWith(github.event.head_commit.message, 'chore(release):')",
        permissions: { actions: 'read' },
        steps: [
          {
            name: "Require the merge queue's green run of this commit",
            env: { GH_TOKEN: '${{ github.token }}' },
          },
        ],
      }
    );
  });

  test('the tag job tags, and nothing else', () => {
    assert.deepEqual(MAIN.jobs['push-release-tag'], TAG_JOB);
  });

  /**
   * A job runs when every job it needs succeeded. With no condition, no
   * tolerated failure and no shell of its own, no job runs past a proof that
   * failed or was skipped. No job waits on `warm-caches`.
   */
  test('each later job waits on the one before it, unconditionally', () => {
    for (const [job, upstream] of [
      ['build-release', 'push-release-tag'],
      ['release', 'build-release'],
      ['publish-docker', 'push-release-tag'],
      ['warm-caches', 'queue-proof'],
    ]) {
      const { steps, ...keys } = MAIN.jobs[job];

      assert.deepEqual(
        Object.keys(keys).sort(),
        ['name', 'needs', 'permissions', 'runs-on', 'timeout-minutes'],
        job
      );
      assert.equal(keys.needs, upstream, job);
      for (const step of steps) {
        const unknown = Object.keys(step).filter((key) => {
          return !['name', 'id', 'uses', 'with', 'run'].includes(key);
        });

        assert.deepEqual(unknown, [], `${job}: ${step.name ?? step.uses}`);
      }
    }
  });
});

describe('what main.yml ships', () => {
  /** The proof is of `GITHUB_SHA`, which is what a bare checkout takes. */
  test('every job works on the proven commit', () => {
    for (const [job, { steps }] of Object.entries(MAIN.jobs)) {
      for (const step of steps.filter(({ uses }) => {
        return uses?.startsWith('actions/checkout@');
      })) {
        const { 'fetch-depth': ignored, ...inputs } = step.with ?? {};

        assert.deepEqual(inputs, {}, job);
      }
    }

    const build = MAIN.jobs['publish-docker'].steps.find(({ uses }) => {
      return uses?.startsWith('docker/build-push-action@');
    });
    assert.equal(build.with.context, '.');
  });

  /**
   * The arm64 leg builds under emulation and can hang after its last stage
   * exits; unbounded, it holds the release for the runner's 6 h default.
   * A normal run takes about 10 minutes.
   */
  test('the Docker publish is bounded well below the runner default', () => {
    assert.ok(MAIN.jobs['publish-docker']['timeout-minutes'] <= 60);
  });
});

/**
 * A merge-queue run reads only the caches `main` saved: another ref's are out
 * of its reach. `warm-caches` is what saves them there.
 */
describe('the caches the merge queue reads', () => {
  const warm = MAIN.jobs['warm-caches']?.steps ?? [];
  const shard = PR.jobs['server-tests'].steps;
  const using = (steps, action) => {
    return steps.find(({ uses }) => {
      return uses?.startsWith(action);
    });
  };
  const jestRun = (steps) => {
    return steps.find(({ run: command }) => {
      return command?.includes('exec jest');
    }).run;
  };

  test('main saves the Jest cache the shards restore', () => {
    const saved = using(warm, 'actions/cache/save@').with;
    const restored = using(shard, 'actions/cache/restore@').with;

    assert.deepEqual(saved, { path: restored.path, key: restored.key });
    assert.ok(jestRun(warm).includes(`--cacheDirectory=${saved.path}`));
    assert.ok(jestRun(shard).includes(`--cacheDirectory=${saved.path}`));
  });

  test('the test that fills the Jest cache exists', () => {
    const [file] = jestRun(warm).match(/tests\/unit\/\S+\.test\.ts/);

    assert.ok(existsSync(`${ROOT}packages/server/${file}`), file);
  });

  test('main saves the Ollama models the smoke stack pulls', () => {
    const action = './.github/actions/setup-ollama';

    assert.ok(using(warm, action));
    assert.ok(using(PR.jobs['smoke-test'].steps, action));
    assert.ok(
      warm.some(({ run: command }) => {
        return /docker-compose\.smoke\.yml up --wait ollama$/m.test(command);
      })
    );
  });
});
