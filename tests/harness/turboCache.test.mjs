import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, matchesGlob } from 'node:path';
import { describe, test } from 'node:test';

import {
  CODE_FILES,
  isAncestor,
  isDirectory,
  outsideReads,
  packageNamed,
  PACKAGES,
  pathsIn,
} from './packageReads.mjs';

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

const turbo = JSON.parse(read('turbo.json'));
/**
 * What a task's hash covers: the directories and globs of the task and of
 * every task it depends on.
 */
const hashed = ({ pkg, task }) => {
  const definition = turbo.tasks[`${pkg.name}#${task}`] ?? turbo.tasks[task];
  const inputs = definition.inputs ?? ['$TURBO_DEFAULT$'];
  const covered = {
    dirs: inputs.includes('$TURBO_DEFAULT$') ? [pkg.dir] : [],
    globs: inputs
      .filter((input) => {
        return input !== '$TURBO_DEFAULT$';
      })
      .map((input) => {
        return input.startsWith('$TURBO_ROOT$/')
          ? input.slice('$TURBO_ROOT$/'.length)
          : join(pkg.dir, input);
      }),
  };
  for (const dependency of definition.dependsOn ?? []) {
    const [name, dependencyTask] = dependency.includes('#')
      ? dependency.split('#')
      : [pkg.name, dependency];
    const upstream = dependencyTask.startsWith('^')
      ? pkg.dependencies.map((each) => {
          return { pkg: packageNamed(each), task: dependencyTask.slice(1) };
        })
      : [{ pkg: packageNamed(name), task: dependencyTask }];
    for (const each of upstream) {
      const { dirs, globs } = hashed(each);
      covered.dirs.push(...dirs);
      covered.globs.push(...globs);
    }
  }
  return covered;
};
/** Whether every file at `path` moves the hash. */
const isHashed = ({ path, dirs, globs }) => {
  const files = isDirectory(path)
    ? globSync(`${path}/**`, { cwd: ROOT }).filter((file) => {
        return !isDirectory(file);
      })
    : [path];
  return files.every((file) => {
    return (
      turbo.globalDependencies.includes(file) ||
      dirs.some((dir) => {
        return `${file}/`.startsWith(`${dir}/`);
      }) ||
      globs.some((glob) => {
        return matchesGlob(file, glob);
      })
    );
  });
};

const undeclaredIn = (pkg) => {
  return outsideReads(pkg)
    .filter(({ task, path }) => {
      if (isAncestor({ path, dir: pkg.dir })) return false;
      return !isHashed({ path, ...hashed({ pkg, task }) });
    })
    .map(({ task, path }) => {
      return `${pkg.name}#${task}: ${path}`;
    });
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

  test('every file outside its package a task reads', () => {
    const undeclared = PACKAGES.flatMap(undeclaredIn);

    assert.deepEqual([...new Set(undeclared)].sort(), []);
  });

  // Minutes of explorations: a release writes these two files and no code. The
  // lockfile, which is hashed, has the versions the manifest asks for.
  test('the kernel tests leave out what a release writes, and read none of it', () => {
    const { dir, scripts, type } = packageNamed('@naturali/control');
    const reading = CODE_FILES.filter((file) => {
      return (
        file.startsWith(`${dir}/`) &&
        /package\.json|CHANGELOG|\.\.\/dist\b/.test(read(file))
      );
    });

    assert.deepEqual(turbo.tasks['@naturali/control#test'], {
      // The build's hash has the version, and no test reads what it writes.
      dependsOn: [],
      inputs: ['$TURBO_DEFAULT$', '!package.json', '!CHANGELOG.md'],
      outputs: [],
    });
    assert.deepEqual(reading, []);
    // What else of the manifest a run reads. To change it, change an input too.
    assert.deepEqual(
      [type, scripts.test],
      ['module', 'jest --projects tests/unit']
    );
  });

  // A path joined to the repository root at run time is seen only when it is
  // spelled from `packages/`.
  test('only the sitemap dates name the repository root', () => {
    const naming = CODE_FILES.filter((file) => {
      return pathsIn(file).includes('.');
    });

    assert.deepEqual(naming, ['packages/website/scripts/sitemapLastmod.ts']);
  });
});
