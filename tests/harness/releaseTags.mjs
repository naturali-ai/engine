import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

export const git = (args) => {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
};

/**
 * The newest version whose tag is pushed. `main.yml` tags a release only on
 * the merge queue's proof of it, so a merged release can lack its tag; its migrations then
 * count as unreleased, which checks more of them, never fewer.
 */
export const newestTaggedVersion = (args) => {
  const version = args.versions.find(args.isTagged);
  if (!version) {
    throw new Error('No published version has a pushed tag');
  }
  return version;
};

/** Published versions, newest first; the first is `lerna.json`'s. */
export const publishedVersions = () => {
  const changelog = fs.readFileSync(
    path.join(repoRoot, 'CHANGELOG.md'),
    'utf8'
  );
  return [...changelog.matchAll(/^#{1,2} \[(\d+\.\d+\.\d+)\]/gm)].map(
    (match) => {
      return match[1];
    }
  );
};

export const isTagPushed = (version) => {
  return (
    git(['ls-remote', '--tags', 'origin', `refs/tags/v${version}`]).trim() !==
    ''
  );
};

const hasTag = (tag) => {
  try {
    git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};

const LOCK_TIMEOUT_MS = 120_000;

/**
 * Test files run in parallel processes, and two fetches into one shallow
 * repository fail (`shallow file has changed since we read it`), so one
 * process fetches at a time; a lock held past the timeout fails closed.
 */
const withFetchLock = (fn) => {
  const lock = path.join(
    path.resolve(repoRoot, git(['rev-parse', '--git-common-dir']).trim()),
    'harness-release-tag.lock'
  );
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() > deadline) {
        throw error;
      }
      Atomics.wait(sleeper, 0, 0, 100);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
};

/**
 * The tag of a published release, present locally. A shallow checkout (CI)
 * lacks it, so it is fetched on a miss; anything else fails closed.
 */
export const releaseTag = (version) => {
  const tag = `v${version}`;
  if (hasTag(tag)) {
    return tag;
  }
  withFetchLock(() => {
    if (hasTag(tag)) {
      return;
    }
    const shallow =
      git(['rev-parse', '--is-shallow-repository']).trim() === 'true';
    git([
      'fetch',
      '--quiet',
      '--no-tags',
      ...(shallow ? ['--depth=1'] : []),
      'origin',
      `refs/tags/${tag}:refs/tags/${tag}`,
    ]);
  });
  return tag;
};

/** The files a published release carries under `directory`. */
export const filesInRelease = (args) => {
  return git([
    'ls-tree',
    '-r',
    '--name-only',
    releaseTag(args.version),
    '--',
    args.directory,
  ])
    .split('\n')
    .filter(Boolean);
};
