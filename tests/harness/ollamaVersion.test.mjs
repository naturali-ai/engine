import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

/**
 * The Ollama version is written once, in `docker-compose.ollama.yml`. The
 * action reads it for the key of the model cache, and compose pulls the image.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const { load } = createRequire(join(ROOT, 'packages/server/package.json'))(
  'js-yaml'
);
const yaml = (file) => {
  return load(readFileSync(join(ROOT, file), 'utf-8'));
};

const { image } = yaml('tests/docker-compose.ollama.yml').services.ollama;
const { steps } = yaml('.github/actions/setup-ollama/action.yml').runs;

describe('the Ollama version', () => {
  test('is written in one file', () => {
    const { stdout } = spawnSync(
      'git',
      [
        'grep',
        '-lE',
        'ollama/ollama:[0-9]',
        '--',
        '.github',
        'tests',
        '.claude',
      ],
      { cwd: ROOT, encoding: 'utf-8' }
    );
    assert.deepEqual(stdout.trim().split('\n'), [
      'tests/docker-compose.ollama.yml',
    ]);
  });

  test('is part of the key of the model cache', () => {
    const cache = steps.find(({ uses }) => {
      return uses?.startsWith('actions/cache@');
    });
    assert.equal(
      cache.with.key,
      'ollama-models-${{ steps.ollama.outputs.version }}'
    );

    const output = join(mkdtempSync(join(tmpdir(), 'ollama-version-')), 'out');
    const { run } = steps.find(({ id }) => {
      return id === 'ollama';
    });
    const { status, stderr } = spawnSync('bash', ['-e', '-c', run], {
      cwd: ROOT,
      env: { ...process.env, GITHUB_OUTPUT: output },
      encoding: 'utf-8',
    });
    assert.equal(status, 0, stderr);
    assert.equal(
      readFileSync(output, 'utf-8').trim(),
      `version=${image.split(':')[1]}`
    );
  });
});
