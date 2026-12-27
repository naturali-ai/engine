import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { describe, test } from 'node:test';

import {
  patternMatches,
  PR,
  readYaml,
  ROOT,
  startedJobs,
} from './prWorkflow.mjs';

/**
 * A pull request that changes a file the tutorials run reads runs it. The files
 * come from the job's steps, its compose file and the Dockerfile, and a key,
 * mount or step these readers do not know fails the test.
 */

const JOB = 'tutorials-test';
const TUTORIALS = 'packages/website/docs/tutorials';

const TRACKED = execFileSync('git', ['ls-files', '-z'], {
  cwd: ROOT,
  encoding: 'utf-8',
  maxBuffer: 64 * 1024 * 1024,
})
  .split('\0')
  .filter(Boolean);

/** The tracked files at `path`, a file or a directory. */
const filesAt = (path) => {
  const dir = path.replace(/\/$/, '');
  return TRACKED.filter((file) => {
    return file === dir || file.startsWith(`${dir}/`);
  });
};

const trackedAt = (path) => {
  const files = filesAt(path);
  assert.ok(files.length > 0, `${path} names no tracked file`);
  return files;
};

const assertKnownKeys = (args) => {
  const unknown = Object.keys(args.value).filter((key) => {
    return !args.known.includes(key);
  });
  assert.deepEqual(unknown, [], `${args.where}: state which files these read`);
};

/** What a job's steps name: local actions, and the paths in their commands. */
const stepPaths = (args) => {
  return args.steps.flatMap(({ uses, run }) => {
    if (uses?.startsWith('./')) return [posix.normalize(uses)];
    if (uses) return [];
    const paths = run.split(/\s+/).filter((word) => {
      return filesAt(word).length > 0;
    });
    assert.ok(paths.length > 0, `no tracked file in: ${run}`);
    return paths;
  });
};

/** The repository paths a Dockerfile copies in from the build context. */
const copiedPaths = (args) => {
  const lines = readFileSync(join(ROOT, args.file), 'utf-8')
    .replace(/\\\n/g, ' ')
    .split('\n');
  return lines.flatMap((line) => {
    if (/^\s*ADD\s|--mount=type=bind/.test(line)) {
      assert.fail(`${args.file}: state which files this reads: ${line}`);
    }
    if (!/^\s*COPY\s/.test(line) || /\s--from=/.test(line)) return [];
    const sources = line.trim().split(/\s+/).slice(1, -1);
    return sources.filter((source) => {
      return !source.startsWith('--');
    });
  });
};

/** A package's own README and changelog, which its build copies and never reads. */
const isPackageNote = (file) => {
  return /^packages\/[^/]+\/(README|CHANGELOG)\.md$/.test(file);
};

/** The files a compose stack mounts, and those its images are built from. */
const composeInputs = (args) => {
  const stack = readYaml(args);
  assertKnownKeys({ value: stack, known: ['services'], where: args.file });
  const at = (path) => {
    return posix.join(posix.dirname(args.file), path);
  };

  return Object.entries(stack.services).flatMap(([name, service]) => {
    const where = `${args.file} ${name}`;
    assertKnownKeys({
      value: service,
      known: [
        'build',
        'command',
        'depends_on',
        'environment',
        'healthcheck',
        'image',
        'stop_grace_period',
        'tmpfs',
        'volumes',
      ],
      where,
    });

    const mounted = (service.volumes ?? []).flatMap((volume) => {
      assert.match(String(volume), /^\.[^:$]*:/, `${where}: unread mount`);
      return trackedAt(at(volume.split(':')[0]));
    });
    if (!service.build) return mounted;

    assertKnownKeys({
      value: service.build,
      known: ['context', 'target'],
      where: `${where} build`,
    });
    const dockerfile = posix.join(at(service.build.context), 'Dockerfile');
    const copied = copiedPaths({ file: dockerfile })
      .flatMap(trackedAt)
      .filter((file) => {
        return !isPackageNote(file);
      });
    return [...mounted, dockerfile, ...copied];
  });
};

const tutorialsInputs = () => {
  const files = stepPaths(PR.jobs[JOB]).flatMap(trackedAt);
  const stacks = files.filter((file) => {
    return /docker-compose[^/]*\.yml$/.test(file);
  });
  assert.ok(stacks.length > 0, `${JOB} runs no compose file`);
  return [
    ...new Set([
      ...files,
      ...stacks.flatMap((file) => {
        return composeInputs({ file });
      }),
    ]),
  ];
};

describe('tutorials CI triggers', () => {
  const inputs = tutorialsInputs();

  test('the inputs hold the pages, the runner, the stack and its mocks', () => {
    for (const file of [
      `${TUTORIALS}/permissions.md`,
      `${TUTORIALS}/fixtures/receipt.png`,
      'Dockerfile',
      'packages/server/src/server.ts',
      'tests/.tutorialsignore',
      'tests/compose-test.sh',
      'tests/docker-compose.tutorials.yml',
      'tests/mocks/modelStub.mjs',
      'tests/run-tutorials.sh',
      'tests/tutorials-tests.sh',
    ]) {
      assert.ok(inputs.includes(file), file);
    }
  });

  test('a change to any one input starts the tutorials', () => {
    const skipped = inputs.filter((file) => {
      return !startedJobs({ files: [file] }).includes(JOB);
    });
    assert.deepEqual(skipped, []);
  });

  test('a tutorial page starts no other heavy job but the site build', () => {
    assert.deepEqual(startedJobs({ files: [`${TUTORIALS}/permissions.md`] }), [
      'changes',
      'docs-lint',
      'website-build',
      JOB,
      'release-lockfile',
      'all-checks',
    ]);
  });

  test('Markdown the run does not read skips the tutorials', () => {
    const others = TRACKED.filter((file) => {
      return file.endsWith('.md') && !inputs.includes(file);
    });
    assert.ok(others.includes('packages/website/docs/modules/agents.md'));
    assert.ok(!startedJobs({ files: others }).includes(JOB));
  });
});

describe('patternMatches', () => {
  test('reads a pattern as paths-filter does', () => {
    for (const [pattern, file, expected] of [
      ['**/*.md', 'README.md', true],
      ['**/*.md', '.claude/rules/tests.md', true],
      ['**/*.md', 'tests/.tutorialsignore', false],
      ['!**/*.md', 'tests/.tutorialsignore', true],
      ['!**/*.md', 'docs/a.md', false],
      ['docs/**', 'docs/a/b.md', true],
      ['docs/*', 'docs/a/b.md', false],
      ['docs/**', 'docsx/a.md', false],
    ]) {
      assert.equal(patternMatches({ pattern, file }), expected, pattern + file);
    }
  });

  test('refuses glob syntax it does not implement', () => {
    assert.throws(() => {
      return patternMatches({ pattern: 'docs/{a,b}/**', file: 'docs/a/b' });
    }, /unsupported glob syntax/);
  });
});
