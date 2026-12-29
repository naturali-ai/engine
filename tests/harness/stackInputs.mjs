import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

import { PR, readYaml, ROOT } from './prWorkflow.mjs';

/**
 * The files a compose job of `pr.yml` reads, from its steps, its compose file
 * and the Dockerfile. A key, mount or step these readers do not know fails.
 */

const { scripts: SCRIPTS } = JSON.parse(
  readFileSync(join(ROOT, 'package.json'), 'utf-8')
);

export const TRACKED = execFileSync('git', ['ls-files', '-z'], {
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
    const script = run.match(/^pnpm run ([\w:-]+)$/)?.[1];
    const command = script ? SCRIPTS[script] : run;
    const paths = command.split(/\s+/).filter((word) => {
      return filesAt(word).length > 0;
    });
    assert.ok(paths.length > 0, `no tracked file in: ${command}`);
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
        'pull_policy',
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
      known: ['args', 'context', 'target'],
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

/** Every tracked file a compose job of `pr.yml` reads. */
export const stackInputs = (args) => {
  const files = stepPaths(PR.jobs[args.job]).flatMap(trackedAt);
  const stacks = files.filter((file) => {
    return /docker-compose[^/]*\.yml$/.test(file);
  });
  assert.ok(stacks.length > 0, `${args.job} runs no compose file`);
  return [
    ...new Set([
      ...files,
      ...stacks.flatMap((file) => {
        return composeInputs({ file });
      }),
    ]),
  ];
};
