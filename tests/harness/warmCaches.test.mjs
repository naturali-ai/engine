import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';

/**
 * A merge-queue run reads only the caches `main` saved: another ref's are out
 * of its reach. `warm-caches.yml` saves them there, and `nightly.yml` the
 * Ollama models. A cache saved under another key, path or toolchain than the
 * one the queue reads is a cold start nothing reports.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const { load } = createRequire(join(ROOT, 'packages/server/package.json'))(
  'js-yaml'
);
const workflow = (file) => {
  return load(readFileSync(`${ROOT}.github/workflows/${file}`, 'utf-8'));
};
const WARM = workflow('warm-caches.yml');
const PR = workflow('pr.yml');
const NIGHTLY = workflow('nightly.yml');

const warm = WARM.jobs['warm-caches'];
const shard = PR.jobs['server-tests'];

const using = ({ steps }, action) => {
  return steps.find(({ uses }) => {
    return uses?.startsWith(action);
  });
};
const jestRun = ({ steps }) => {
  return steps.find(({ run }) => {
    return run?.includes('exec jest');
  }).run;
};

describe('the caches the merge queue reads', () => {
  test('main saves the Jest cache the shards restore', () => {
    const saved = using(warm, 'actions/cache/save@').with;
    const restored = using(shard, 'actions/cache/restore@').with;

    assert.deepEqual(saved, { path: restored.path, key: restored.key });
    assert.ok(jestRun(warm).includes(`--cacheDirectory=${saved.path}`));
    assert.ok(jestRun(shard).includes(`--cacheDirectory=${saved.path}`));
  });

  test('both run on the same toolchain, which Jest keys its entries by', () => {
    assert.equal(warm['runs-on'], shard['runs-on']);
    assert.deepEqual(
      using(warm, 'actions/setup-node@'),
      using(shard, 'actions/setup-node@')
    );
  });

  test('main saves again when a file of the key changes', () => {
    const { key } = using(warm, 'actions/cache/save@').with;
    const [, files] = key.match(/hashFiles\(([^)]*)\)/);

    assert.deepEqual(WARM.on, {
      push: {
        branches: ['main'],
        paths: [
          ...files.split(', ').map((file) => {
            return file.replaceAll("'", '');
          }),
          '.github/workflows/warm-caches.yml',
        ],
      },
    });
  });

  test('the test that fills the Jest cache exists', () => {
    const [file] = jestRun(warm).match(/tests\/unit\/\S+\.test\.ts/);

    assert.ok(existsSync(`${ROOT}packages/server/${file}`), file);
  });

  test('the nightly run on main saves the Ollama models the queue restores', () => {
    const action = './.github/actions/setup-ollama';

    assert.equal(using(warm, action), undefined);
    assert.ok(using(PR.jobs['previous-release-smoke'], action));
    for (const job of Object.values(NIGHTLY.jobs)) {
      assert.ok(using(job, action));
    }
  });

  test('the job can only read the repository', () => {
    assert.deepEqual(warm.permissions, { contents: 'read' });
  });
});
