import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

/**
 * A commit reaches `main` only through the merge queue, and the queue's run
 * of `pr.yml` on that commit is the one proof it is tested. `main.yml` checks
 * that the run exists and publishes; it defines no check of its own, so the
 * checks have one definition and a release ships only what the queue proved.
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

/**
 * Runs the proof step with a `gh` that answers each call with the next of
 * `answers` (a count, or `fail` for an API error; the last one repeats) and a
 * `sleep` that returns at once.
 */
const runProof = ({ answers }) => {
  const [, script] = jobBlock('queue-proof').split(/\n {8}run: \|\n/);
  assert.ok(script, 'queue-proof has no run step');

  const bin = mkdtempSync(join(tmpdir(), 'queue-proof-'));
  const calls = join(bin, 'calls');
  writeFileSync(calls, '');
  writeFileSync(
    join(bin, 'gh'),
    [
      '#!/bin/bash',
      `echo "$*" >> "${calls}"`,
      `answers=(${answers.join(' ')})`,
      `n=$(($(wc -l < "${calls}") - 1))`,
      '[ "$n" -ge "${#answers[@]}" ] && n=$((${#answers[@]} - 1))',
      '[ "${answers[$n]}" = fail ] && exit 1',
      'echo "${answers[$n]}"',
    ].join('\n')
  );
  writeFileSync(join(bin, 'sleep'), '#!/bin/bash\nexit 0\n');
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'sleep'), 0o755);

  const source = script.replace(/^ {10}/gm, '').split(/\n {8}\S/)[0];
  const { status } = spawnSync('bash', ['-e', '-c', source], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_SHA: SHA,
    },
  });

  return { status, calls: readFileSync(calls, 'utf-8').trim().split('\n') };
};

describe('the queue proof', () => {
  test('passes on a successful merge-queue run of pr.yml for this commit', () => {
    const { status, calls } = runProof({ answers: [1] });

    assert.equal(status, 0);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /repos\/o\/r\/actions\/workflows\/pr\.yml\/runs\?/);

    const query = new URLSearchParams(calls[0].match(/\?(\S+)/)[1]);
    assert.equal(query.get('head_sha'), SHA);
    assert.equal(query.get('event'), 'merge_group');
    assert.equal(query.get('status'), 'success');
  });

  test('fails when no such run exists', () => {
    const { status, calls } = runProof({ answers: [0] });

    assert.notEqual(status, 0);
    assert.ok(calls.length > 1, 'asks again before giving up');
  });

  test('asks again after an API error, then passes', () => {
    const { status, calls } = runProof({ answers: ['fail', 'fail', 1] });

    assert.equal(status, 0);
    assert.equal(calls.length, 3);
  });

  test('fails when the API never answers', () => {
    assert.notEqual(runProof({ answers: ['fail'] }).status, 0);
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

  test('the tag is pushed only after the proof passed', () => {
    const block = jobBlock('push-release-tag');

    assert.match(block, /^ {4}needs: queue-proof$/m);
    assert.doesNotMatch(block, /^ {4}if:/m);
  });

  /** Each job after the tag waits on one job and runs only on its success. */
  test('every job after the tag runs whenever the tag was pushed', () => {
    for (const { job, upstream } of [
      { job: 'build-release', upstream: 'push-release-tag' },
      { job: 'release', upstream: 'build-release' },
      { job: 'publish-docker', upstream: 'push-release-tag' },
    ]) {
      const block = jobBlock(job);

      assert.ok(block.includes(`needs: ${upstream}\n`), job);
      assert.match(block, /!cancelled\(\)/, job);
      assert.ok(block.includes(`needs.${upstream}.result == 'success'`), job);
    }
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
