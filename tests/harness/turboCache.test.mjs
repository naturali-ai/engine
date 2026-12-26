import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, matchesGlob } from 'node:path';
import { describe, test } from 'node:test';

import { stripComments } from './sourceText.mjs';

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

const packageOf = (file) => {
  return file.split('/').slice(0, 2).join('/');
};
const isDirectory = (path) => {
  return (
    existsSync(join(ROOT, path)) && statSync(join(ROOT, path)).isDirectory()
  );
};
const memo = (compute) => {
  const answers = new Map();
  return (key) => {
    if (!answers.has(key)) answers.set(key, compute(key));
    return answers.get(key);
  };
};
// The scanner is slow over every file, and most import and name nothing.
const codeOf = memo((file) => {
  const source = read(file);
  return /['"`]\.|src\/|packages\//.test(source) ? stripComments(source) : '';
});
/** The file at `path`, spelled with or without its extension. */
const resolveFile = (path) => {
  return [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`].find(
    (name) => {
      return existsSync(join(ROOT, name)) && !isDirectory(name);
    }
  );
};
/** The repository file an import in `file` names, or none for a package. */
const resolveImport = ({ file, target }) => {
  return resolveFile(
    target.startsWith('src/')
      ? join(packageOf(file), target)
      : join(dirname(file), target)
  );
};
const importsOf = memo((file) => {
  // The scanner never ends on a stylesheet, and data imports nothing.
  if (!/\.(ts|tsx|mts|mjs|js|cjs)$/.test(file)) return [];
  return [
    ...codeOf(file).matchAll(
      /(?:from|import|require\()\s*\(?\s*'(\.[^']+|src\/[^']+)'/g
    ),
  ].flatMap(([, target]) => {
    return resolveImport({ file, target }) ?? [];
  });
});
/** What the compiler reads for a module: its declarations, when it has them. */
const declarationsOf = (path) => {
  const declarations = path.replace(/\.mjs$/, '.d.mts');
  return existsSync(join(ROOT, declarations)) ? declarations : path;
};
/** The files, and every local module they reach by import, each read `as`. */
const modulesFrom = (
  files,
  as = (path) => {
    return path;
  }
) => {
  const seen = new Set(files);
  for (const file of seen) {
    for (const module of importsOf(file)) seen.add(as(module));
  }
  return [...seen];
};
/** The paths `file` spells out: from its directory, or from the root. */
const pathsIn = memo((file) => {
  // `'..', '..', 'x'` reads what `'../../x'` does.
  const code = codeOf(file).replace(/\.\.(['"])\s*,\s*\1(?=[\w.])/g, '../');
  const literals = [
    ...code.matchAll(/['"`]((?:\.\.\/|packages\/)[^'"`\n]*)/g),
  ].filter(([, literal]) => {
    // Elsewhere a `packages/` string names nothing on disk.
    return literal.startsWith('../') || /\bREPO_ROOT\b/.test(code);
  });
  return literals.map(([, literal]) => {
    const path = literal.split('${')[0];
    const from = path.startsWith('packages/') ? '.' : dirname(file);
    const target = join(from, path).replace(/\/$/, '');
    return resolveFile(target) ?? target;
  });
});

const turbo = JSON.parse(read('turbo.json'));
const PACKAGES = globSync('packages/*/package.json', { cwd: ROOT }).map(
  (file) => {
    const json = JSON.parse(read(file));
    const dependencies = Object.entries({
      ...json.dependencies,
      ...json.devDependencies,
    })
      .filter(([, version]) => {
        return version.startsWith('workspace:');
      })
      .map(([name]) => {
        return name;
      });
    return { dir: dirname(file), ...json, dependencies };
  }
);
const packageNamed = (name) => {
  return PACKAGES.find((pkg) => {
    return pkg.name === name;
  });
};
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

const CODE =
  'packages/*/{*,{src,scripts,tests,cli,typetests}/**/*}.{ts,tsx,mjs,js,cjs}';
const CODE_FILES = globSync(CODE, { cwd: ROOT }).filter((file) => {
  return !/\/(node_modules|dist|build|generated)\//.test(file);
});
const isTestFile = (file) => {
  return /\/tests\/|\.test\./.test(file);
};
/**
 * What each file of a package reads outside it, and the tasks that read it. A
 * test's path is read when it runs, so only its imports reach the typecheck.
 */
const outsideReads = (pkg) => {
  const files = CODE_FILES.filter((file) => {
    return file.startsWith(`${pkg.dir}/`);
  });
  const reads = [];
  const add = ({ paths, tasks }) => {
    for (const path of paths) {
      if (path.startsWith(`${pkg.dir}/`)) continue;
      for (const task of tasks) {
        if (task in pkg.scripts) reads.push({ task, path });
      }
    }
  };
  const sources = files.filter((file) => {
    return !isTestFile(file);
  });
  const tests = files.filter(isTestFile);
  const typed = tests.filter((file) => {
    return /\.tsx?$/.test(file);
  });
  const all = ['build', 'typecheck', 'test'];
  add({ paths: modulesFrom(sources), tasks: all });
  add({ paths: sources.flatMap(pathsIn), tasks: all });
  add({ paths: modulesFrom(typed, declarationsOf), tasks: ['typecheck'] });
  add({ paths: modulesFrom(tests), tasks: ['test'] });
  add({ paths: tests.flatMap(pathsIn), tasks: ['test'] });
  return reads;
};
/** A base other paths are joined to, which are then checked themselves. */
const isAncestor = ({ path, dir }) => {
  return path === '.' || `${dir}/`.startsWith(`${path}/`);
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

  // A path joined to the repository root at run time is seen only when it is
  // spelled from `packages/`.
  test('only the sitemap dates name the repository root', () => {
    const naming = CODE_FILES.filter((file) => {
      return pathsIn(file).includes('.');
    });

    assert.deepEqual(naming, ['packages/website/scripts/sitemapLastmod.ts']);
  });
});
