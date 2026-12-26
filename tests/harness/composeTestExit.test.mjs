import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const script = path.join(repoRoot, 'tests/compose-test.sh');

/**
 * Runs the script against a `docker` stub answering `up` and `ps`: its exit
 * status, and the arguments of each `docker` call.
 */
const runScript = ({ upCode = 0, container = 'exited 0', backend }) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-test-'));
  fs.writeFileSync(
    path.join(bin, 'docker'),
    `#!/bin/sh\necho "$*" >> ${bin}/calls\ncase " $* " in *" up "*) exit ${upCode};; *" ps "*) printf '%s' '${container}';; esac\n`,
    { mode: 0o755 }
  );
  const { status } = spawnSync('bash', [script, 'stack.yml', 'smoke-test'], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      MODEL_BACKEND: backend ?? '',
    },
    encoding: 'utf-8',
  });
  const calls = path.join(bin, 'calls');
  return {
    status,
    calls: fs.existsSync(calls)
      ? fs.readFileSync(calls, 'utf-8').trim().split('\n')
      : [],
  };
};

const run = (args) => {
  return runScript(args).status;
};

describe('compose-test.sh', () => {
  test('passes when the test service exited 0', () => {
    assert.equal(run({ upCode: 0, container: 'exited 0' }), 0);
  });

  test('fails when a dependency failed and the test service never started', () => {
    assert.equal(run({ upCode: 0, container: 'created 0' }), 1);
  });

  test('fails when the test service has no container', () => {
    assert.equal(run({ upCode: 0, container: '' }), 1);
  });

  test('fails when the test service failed', () => {
    assert.notEqual(run({ upCode: 1, container: 'exited 1' }), 0);
  });

  test('runs the stack alone on the default backend', () => {
    for (const backend of [undefined, 'stub']) {
      const { calls } = runScript({ backend });
      assert.equal(calls.length, 2);
      for (const call of calls) {
        assert.match(call, /^compose -f stack\.yml (up|ps) /);
      }
    }
  });

  test('adds the Ollama override to every call when asked for it', () => {
    const { status, calls } = runScript({ backend: 'ollama' });
    assert.equal(status, 0);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.match(
        call,
        /^compose -f stack\.yml -f \S*tests\/docker-compose\.ollama\.yml (up|ps) /
      );
    }
  });

  test('refuses a backend it does not know before starting anything', () => {
    const { status, calls } = runScript({ backend: 'olama' });
    assert.notEqual(status, 0);
    assert.deepEqual(calls, []);
  });

  test('every compose test run goes through it', () => {
    const files = [
      'package.json',
      ...fs
        .readdirSync(path.join(repoRoot, '.github/workflows'))
        .map((file) => {
          return `.github/workflows/${file}`;
        }),
    ];
    const bypasses = files.filter((file) => {
      return fs
        .readFileSync(path.join(repoRoot, file), 'utf-8')
        .includes('--exit-code-from');
    });
    assert.deepEqual(bypasses, []);
  });
});
