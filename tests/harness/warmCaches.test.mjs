import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { partitionTestFiles } from '../../packages/server/tests/unit/lightProject.mjs';

/**
 * A merge-queue run reads only the caches `main` saved: another ref's are out
 * of its reach. `warm-caches.yml` saves them there. A cache saved under
 * another key, path or toolchain than the one the queue reads is a cold start
 * nothing reports.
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

  test('a test of each Jest project fills the cache', () => {
    const files = new Set(
      jestRun(warm)
        .match(/tests\/unit\/\S+\.test\.ts/g)
        .map((file) => {
          return join(ROOT, 'packages/server', file);
        })
    );
    const { database, light } = partitionTestFiles();

    assert.ok(!files.isDisjointFrom(new Set(database)), 'database');
    assert.ok(!files.isDisjointFrom(new Set(light)), 'light');
  });

  test('main saves the Ollama models the smoke stack pulls', () => {
    const action = './.github/actions/setup-ollama';

    assert.ok(using(warm, action));
    assert.ok(using(PR.jobs['smoke-test'], action));
    assert.ok(
      warm.steps.some(({ run }) => {
        return /docker-compose\.smoke\.yml up --wait ollama$/m.test(run);
      })
    );
  });

  test('the job can only read the repository', () => {
    assert.deepEqual(warm.permissions, { contents: 'read' });
  });
});
