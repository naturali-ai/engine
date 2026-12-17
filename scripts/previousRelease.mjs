/**
 * The previous release: the newest `CHANGELOG.md` version whose `v<version>`
 * tag is on `origin` and whose image is on Docker Hub, with the image it was
 * published as. A release PR adds its own heading before its tag exists, and
 * `main.yml` pushes the tag before it publishes the image.
 *
 * `tests/harness/previousRelease.test.mjs` pins these rules.
 *
 * Usage: node scripts/previousRelease.mjs   (prints `<version> <image>`)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The Docker Hub repository releases are published under. */
export const RELEASE_REPOSITORY = 'naturali/engine';

export const previousRelease = async (args) => {
  const tags = new Set(args.tags);
  for (const match of args.changelog.matchAll(
    /^#{1,2} \[(\d+\.\d+\.\d+)\]/gm
  )) {
    if (!tags.has(`v${match[1]}`)) continue;
    const image = await args.imageOf(match[1]);
    if (image) return { version: match[1], image };
  }
  throw new Error(
    'CHANGELOG.md names no published release (no v<version> tag on origin with its image on Docker Hub)'
  );
};

const remoteTags = () => {
  return execFileSync(
    'git',
    ['ls-remote', '--tags', '--refs', 'origin', 'v*'],
    { encoding: 'utf8' }
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      return line.split('\trefs/tags/')[1];
    });
};

/** `<repository>:<version>` when the release repository holds the tag. */
export const publishedImageOf = (args) => {
  return async (version) => {
    const repository = RELEASE_REPOSITORY;
    return (await args.hasTag({ repository, version }))
      ? `${repository}:${version}`
      : null;
  };
};

const dockerHubHasTag = async (args) => {
  const response = await fetch(
    `https://hub.docker.com/v2/repositories/${args.repository}/tags/${args.version}`
  );
  if (response.status === 404) {
    return false;
  }
  if (!response.ok) {
    throw new Error(
      `Docker Hub answered ${response.status} for ${args.repository}:${args.version}`
    );
  }
  return true;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
  const changelog = fs.readFileSync(`${root}/CHANGELOG.md`, 'utf8');
  const { version, image } = await previousRelease({
    changelog,
    tags: remoteTags(),
    imageOf: publishedImageOf({ hasTag: dockerHubHasTag }),
  });
  process.stdout.write(`${version} ${image}\n`);
}
