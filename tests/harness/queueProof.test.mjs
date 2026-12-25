import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

/**
 * The merge queue's run of `pr.yml` on a commit is the one proof that commit
 * is tested. `main.yml` checks that the run exists and publishes; it defines
 * no check of its own, so the checks have one definition and a release ships
 * only what the queue proved.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const MAIN_WORKFLOW = readFileSync(
  `${ROOT}.github/workflows/main.yml`,
  'utf-8'
);

const [, jobsText] = MAIN_WORKFLOW.split(/\njobs:\n/);
const starts = [...jobsText.matchAll(/^ {2}["']?([\w-]+)["']?\s*:/gm)];
const jobs = new Map(
  starts.map((match, index) => {
    return [match[1], jobsText.slice(match.index, starts[index + 1]?.index)];
  })
);

const jobBlock = (name) => {
  assert.ok(jobs.has(name), `job ${name} not found`);
  return jobs.get(name);
};

const SHA = '0697ec230e7d0697ec230e7d0697ec230e7d0697';

const run = (conclusion) => {
  return { conclusion };
};

/**
 * Runs the proof step with a `gh` that answers each call with the next of
 * `answers` (the runs the API lists, `fail` for an API error, or `raw:<text>`
 * for output that is no count; the last one repeats), filtered by the step's
 * own `--jq`, and a `sleep` that returns at once.
 */
const runProof = ({ answers }) => {
  const [, script] = jobBlock('queue-proof').split(/\n {8}run: \|\n/);
  assert.ok(script, 'queue-proof has no run step');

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
      `echo "$2" >> "${calls}"`,
      `n=$(($(wc -l < "${calls}") - 1))`,
      `[ "$n" -ge ${answers.length} ] && n=${answers.length - 1}`,
      `answer=$(cat "${bin}/answer-$n")`,
      '[ "$answer" = fail ] && exit 1',
      '[ "${answer#raw:}" != "$answer" ] && echo "${answer#raw:}" && exit 0',
      '[ "$1" = api ] && [ "$3" = --jq ] || exit 2',
      'echo "$answer" | jq -r "$4"',
    ].join('\n')
  );
  writeFileSync(join(bin, 'sleep'), '#!/bin/bash\nexit 0\n');
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'sleep'), 0o755);

  const { status } = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script],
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

    const [path, query] = calls[0].split('?');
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
    for (const runs of [
      [],
      [run('failure')],
      [run('cancelled')],
      [run('skipped')],
      [run(null)],
    ]) {
      const { status, calls } = runProof({ answers: [runs] });

      assert.notEqual(status, 0, JSON.stringify(runs));
      assert.ok(calls.length > 1, 'asks again before giving up');
    }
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
    assert.deepEqual(
      [...jobs.keys()],
      [
        'queue-proof',
        'push-release-tag',
        'build-release',
        'release',
        'publish-docker',
      ]
    );
  });

  test('the proof runs on a release commit', () => {
    assert.match(
      jobBlock('queue-proof'),
      /^ {4}if: "startsWith\(github\.event\.head_commit\.message, 'chore\(release\):'\)"$/m
    );
  });

  /**
   * A job runs when every job it needs succeeded, so a chain with no
   * condition of its own cannot run past a proof that failed or was skipped.
   */
  test('the proof is the only condition, and nothing may fail quietly', () => {
    const conditions = MAIN_WORKFLOW.split('\n').filter((line) => {
      return /^\s*(?:- )?["']?(?:if|continue-on-error)["']?\s*:/.test(line);
    });

    assert.deepEqual(conditions, [
      `    if: "startsWith(github.event.head_commit.message, 'chore(release):')"`,
    ]);
  });

  test('each job waits on the one before it', () => {
    for (const [job, upstream] of [
      ['push-release-tag', 'queue-proof'],
      ['build-release', 'push-release-tag'],
      ['release', 'build-release'],
      ['publish-docker', 'push-release-tag'],
    ]) {
      const needs = jobBlock(job).match(/^ {4}needs:.*$/gm);

      assert.deepEqual(needs, [`    needs: ${upstream}`], job);
    }
    assert.doesNotMatch(jobBlock('queue-proof'), /^ {4}needs:/m);
  });

  test('the proof and the tag run nothing else', () => {
    const steps = (job) => {
      return jobBlock(job).match(/^ {6}- /gm).length;
    };

    assert.equal(steps('queue-proof'), 1);
    assert.equal(steps('push-release-tag'), 3);
  });

  /**
   * The arm64 leg builds under QEMU and can stop producing output without
   * exiting; unbounded, it holds the release for the runner's 6 h default.
   * A normal run takes about 10 minutes.
   */
  test('the Docker publish is bounded well below the runner default', () => {
    const match = jobBlock('publish-docker').match(
      /\n {4}timeout-minutes: (\d+)\n/
    );

    assert.ok(match, 'publish-docker has no job-level timeout-minutes');
    assert.ok(Number(match[1]) <= 60, `timeout-minutes is ${match[1]}`);
  });
});
