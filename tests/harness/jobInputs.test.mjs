import assert from 'node:assert/strict';
import { globSync } from 'node:fs';
import { posix } from 'node:path';
import { describe, test } from 'node:test';

import { affectedInputs } from '../../.github/scripts/jobInputs.mjs';
import {
  isAncestor,
  isDirectory,
  outsideReads,
  packageNamed,
} from './packageReads.mjs';
import { PR, ROOT, startedJobs } from './prWorkflow.mjs';
import { stackInputs, TRACKED } from './stackInputs.mjs';

/**
 * A heavy job skips when the change touches no file it reads, on a pull request
 * and in the merge queue: its base is `main` or the entry ahead, which passed.
 */

const EVENTS = ['pull_request', 'merge_group'];
const SERVER_JOBS = ['server-tests', 'server-test-heap', 'server-coverage'];
const HEAVY = [
  ...SERVER_JOBS,
  'knowledge-eval',
  'smoke-test',
  'tutorials-test',
];

const heavyJobs = (args) => {
  return startedJobs(args).filter((job) => {
    return HEAVY.includes(job);
  });
};

/** The files that, changed alone, leave a job of `jobs` out on either event. */
const skippedBy = ({ files, jobs }) => {
  return files.filter((file) => {
    return EVENTS.some((event) => {
      const started = startedJobs({ files: [file], event });
      return jobs.some((job) => {
        return !started.includes(job);
      });
    });
  });
};

const isMarkdown = (file) => {
  return file.endsWith('.md');
};

/** A package and every workspace package it depends on. */
const withDependencies = (pkg) => {
  return [pkg, ...pkg.dependencies.map(packageNamed).flatMap(withDependencies)];
};

const filesOf = (path) => {
  return TRACKED.filter((file) => {
    return file === path || file.startsWith(`${path}/`);
  });
};

/** The console the server serves when it is built; these jobs never build it. */
const UNBUILT = 'packages/app/dist';

const serverInputs = () => {
  const server = packageNamed('@naturali/engine-server');
  const packages = withDependencies(server);
  const own = packages.flatMap(({ dir }) => {
    return filesOf(dir);
  });
  const outside = packages
    .flatMap((pkg) => {
      return outsideReads(pkg).filter(({ path }) => {
        return path !== UNBUILT && !isAncestor({ path, dir: pkg.dir });
      });
    })
    .flatMap(({ path }) => {
      return isDirectory(path) ? filesOf(path) : [posix.normalize(path)];
    });
  return {
    packages: packages.map(({ dir }) => {
      return dir;
    }),
    // `serverTestsTriggers.test.mjs` holds the Markdown the tests read.
    files: [...new Set([...own, ...outside])].filter((file) => {
      return !isMarkdown(file);
    }),
  };
};

describe('what a heavy job reads starts it', () => {
  test('the server jobs: the package, its dependencies and what they read outside', () => {
    const { packages, files } = serverInputs();

    assert.deepEqual(packages.sort(), [
      'packages/control',
      'packages/postgresdb',
      'packages/server',
    ]);
    assert.ok(files.includes('tests/harness/sourceText.mjs'));
    assert.deepEqual(
      skippedBy({ files, jobs: [...SERVER_JOBS, 'knowledge-eval'] }),
      []
    );
  });

  test('the server jobs build the dependencies of the server alone', () => {
    for (const job of ['server-tests', 'server-test-heap', 'knowledge-eval']) {
      const builds = PR.jobs[job].steps.filter(({ run }) => {
        return /\bbuild\b/.test(run ?? '');
      });
      assert.deepEqual(
        builds.map(({ run }) => {
          return run;
        }),
        ["pnpm turbo run build --filter='@naturali/engine-server^...'"],
        job
      );
    }
  });

  for (const job of ['smoke-test', 'tutorials-test']) {
    test(`${job}: its steps, its stack and what its images copy`, () => {
      const files = stackInputs({ job });

      assert.ok(files.includes('packages/cli/package.json'));
      assert.deepEqual(skippedBy({ files, jobs: [job] }), []);
    });
  }

  test('every heavy job: the workflow, what it runs and the installed versions', () => {
    const files = [
      ...globSync('.github/{actions,scripts}/**/*.*', { cwd: ROOT }),
      '.github/workflows/pr.yml',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'turbo.json',
    ].filter((file) => {
      return !isMarkdown(file);
    });
    assert.deepEqual(skippedBy({ files, jobs: HEAVY }), []);
  });

  test('a path no list names starts every heavy job', () => {
    assert.deepEqual(
      skippedBy({ files: ['packages/new/src/a.ts', 'new.json'], jobs: HEAVY }),
      []
    );
  });
});

describe('what no heavy job reads starts none', () => {
  for (const event of EVENTS) {
    test(`Markdown, the site and the harness, on ${event}`, () => {
      assert.deepEqual(
        heavyJobs({
          files: [
            '.claude/rules/tests.md',
            'packages/website/docs/introduction.md',
            'packages/website/src/pages/index.tsx',
            'tests/harness/jobInputs.test.mjs',
          ],
          event,
        }),
        []
      );
    });

    test(`a tutorial page starts the tutorials alone, on ${event}`, () => {
      const files = ['packages/website/docs/tutorials/permissions.md'];
      assert.deepEqual(heavyJobs({ files, event }), ['tutorials-test']);
    });

    test(`the CLI starts no server test, on ${event}`, () => {
      const files = ['packages/cli/src/index.ts'];
      assert.deepEqual(heavyJobs({ files, event }), [
        'smoke-test',
        'tutorials-test',
      ]);
    });
  }

  test('the queue still builds and tests every entry', () => {
    // Its turbo cache is the one `main` serves.
    const started = startedJobs({ files: ['README.md'], event: 'merge_group' });
    assert.ok(started.includes('build-and-test'));
  });
});

describe('affectedInputs', () => {
  test('no file list reads as a change to every input', () => {
    const affected = affectedInputs({ files: undefined });
    assert.ok(Object.values(affected).every(Boolean));
  });

  test('one read file among unread ones is enough', () => {
    const affected = affectedInputs({
      files: ['README.md', 'packages/server/src/app.ts'],
    });
    assert.ok(Object.values(affected).every(Boolean));
  });
});
