import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, matchesGlob, relative } from 'node:path';
import { describe, test } from 'node:test';

/**
 * A PR reads its own caches and `main`'s, never the queue's. The queue run of
 * a commit executes every turbo task of it, so `turbo-cache.yml` saves that
 * run's cache on `main`, where a hit stands for the task having passed: what a
 * task reads has to be in its hash.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const { load } = createRequire(join(ROOT, 'packages/server/package.json'))(
  'js-yaml'
);
const read = (file) => {
  return readFileSync(join(ROOT, file), 'utf-8');
};
const workflow = (file) => {
  return load(read(`.github/workflows/${file}`));
};

const PR = workflow('pr.yml').jobs['build-and-test'];
const usesOf = (job, action) => {
  return (job?.steps ?? []).filter(({ uses }) => {
    return uses?.startsWith(`${action}@`);
  });
};
const cacheMain = () => {
  const { on, jobs } = workflow('turbo-cache.yml');
  return { on, job: jobs['turbo-cache'] };
};
const runs = ({ steps }, command) => {
  return steps.some(({ run }) => {
    return run === command;
  });
};
const turboRuns = PR.steps.findIndex(({ run }) => {
  return run?.includes('turbo run');
});

/** The TypeScript file an import in `file` names, or none for a package. */
const resolveImport = ({ file, target }) => {
  const path = target.startsWith('src/')
    ? join('packages/server', target)
    : join(dirname(file), target);
  return [path, `${path}.ts`, `${path}/index.ts`].find((name) => {
    return name.endsWith('.ts') && existsSync(join(ROOT, name));
  });
};
const matches = ({ path, globs }) => {
  return globs.some((glob) => {
    return matchesGlob(path, glob);
  });
};
/** The files, and every local module they reach by import. */
const modulesFrom = (files) => {
  const seen = new Set(files);
  for (const file of seen) {
    for (const [, target] of read(file).matchAll(
      /(?:from|import)\s*\(?\s*'(\.[^']+|src\/[^']+)'/g
    )) {
      const module = resolveImport({ file, target });
      if (module) seen.add(module);
    }
  }
  return [...seen];
};

describe('the turbo cache main serves', () => {
  test('every push to main saves it', () => {
    assert.deepEqual(cacheMain().on, { push: { branches: ['main'] } });
  });

  test('it is the cache of the merge-queue run of the pushed commit', () => {
    const { job } = cacheMain();
    const [upload] = usesOf(PR, 'actions/upload-artifact');
    const [download] = usesOf(job, 'actions/download-artifact');
    const find = job.steps.find(({ id }) => {
      return id === 'queue';
    });

    assert.equal(upload.if, "github.event_name == 'merge_group'");
    assert.equal(download.with.name, upload.with.name);
    assert.ok(runs(PR, `tar -cf ${upload.with.path} .turbo`));
    assert.ok(runs(job, `tar -xf ${upload.with.path}`));
    assert.equal(download.with['run-id'], '${{ steps.queue.outputs.run-id }}');
    assert.match(find.run, /head_sha=\$GITHUB_SHA&event=merge_group/);
    assert.ok(PR.steps.indexOf(upload) > turboRuns);
  });

  test('a PR restores it under the key main saves', () => {
    const [saved] = usesOf(cacheMain().job, 'actions/cache/save');
    const restored = usesOf(PR, 'actions/cache/restore').find((step) => {
      return (
        step.with['restore-keys'].trim() === '${{ runner.os }}-turbo-main-'
      );
    });

    assert.equal(
      saved.with.key,
      '${{ runner.os }}-turbo-main-${{ github.sha }}'
    );
    assert.equal(restored.with.path, saved.with.path);
    assert.equal(restored.if, undefined);
    assert.ok(PR.steps.indexOf(restored) < turboRuns);
  });

  // `build-release` dates the website's pages from the full git history, which
  // is not in the hash: a page built from a shallow checkout must not serve it.
  test('no other job reads or saves a turbo cache', () => {
    const users = globSync('.github/workflows/*.yml', { cwd: ROOT })
      .flatMap((file) => {
        return Object.entries(load(read(file)).jobs);
      })
      .filter(([, { steps }]) => {
        return /-turbo-/.test(JSON.stringify(steps));
      })
      .map(([name]) => {
        return name;
      });

    assert.deepEqual(users.sort(), ['build-and-test', 'turbo-cache']);
  });

  test('the job runs no repository code and writes nothing to the repository', () => {
    const { job } = cacheMain();

    assert.deepEqual(job.permissions, { actions: 'read' });
    assert.deepEqual(usesOf(job, 'actions/checkout'), []);
  });
});

describe('what a turbo task reads is in its hash', () => {
  const turbo = JSON.parse(read('turbo.json'));

  test('the toolchain and the job that runs the tasks', () => {
    assert.deepEqual(turbo.globalDependencies, [
      'package.json',
      '.github/workflows/pr.yml',
    ]);
  });

  test('the lint configuration of the root', () => {
    assert.deepEqual(turbo.tasks.lint.inputs, [
      '$TURBO_DEFAULT$',
      '$TURBO_ROOT$/eslint.config.js',
      '$TURBO_ROOT$/.prettierrc.js',
    ]);
  });

  test('every file outside its package the website build reads', () => {
    const website = 'packages/website';
    const { inputs } = turbo.tasks['@naturali/engine-website#build'];
    const outside = modulesFrom(
      globSync(`${website}/{*,scripts/**/*}.ts`, { cwd: ROOT })
    ).filter((file) => {
      return !file.startsWith(`${website}/`);
    });
    const undeclared = outside.filter((file) => {
      return !matches({ path: relative(website, file), globs: inputs });
    });

    assert.ok(outside.length > 0);
    assert.deepEqual(undeclared, []);
    // `generateAgentSurfaces.ts` prints the release's version.
    assert.ok(inputs.includes('$TURBO_ROOT$/lerna.json'));
  });
});
