/**
 * The images the test jobs run, pinned in `testImages.json` by the variable
 * each consumer reads, and their mirror: one package, so one visibility.
 *
 *   select  points each variable at the mirror (`GITHUB_ENV`) when it holds the
 *           digest; an image it lacks, as in the PR that pins it, stays on
 *           Docker Hub
 *   mirror  copies what the mirror lacks (`mirror-test-images.yml`)
 *
 * `tests/harness/testImageSource.test.mjs` pins these rules.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MIRROR = 'ghcr.io/naturali-ai/engine-test-images';

export const readTestImages = () => {
  const pins = JSON.parse(
    fs.readFileSync(new URL('../testImages.json', import.meta.url), 'utf8')
  );
  return Object.entries(pins).map(([variable, pin]) => {
    const [tagged, digest] = pin.split('@');
    return { variable, tagged, digest };
  });
};

const isMirrored = ({ digest }) => {
  const { status } = spawnSync(
    'docker',
    ['buildx', 'imagetools', 'inspect', `${MIRROR}@${digest}`],
    { stdio: ['ignore', 'ignore', 'inherit'] }
  );
  return status === 0;
};

const select = () => {
  const images = readTestImages();
  const mirrored = images.filter(isMirrored);
  for (const { tagged } of images) {
    if (
      !mirrored.some((image) => {
        return image.tagged === tagged;
      })
    ) {
      process.stdout.write(
        `::warning::${MIRROR} does not hold ${tagged}: pulling it from Docker Hub.\n`
      );
    }
  }
  fs.appendFileSync(
    process.env.GITHUB_ENV,
    mirrored
      .map(({ variable, digest }) => {
        return `${variable}=${MIRROR}@${digest}\n`;
      })
      .join('')
  );
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `missing=${mirrored.length < images.length}\n`
  );
};

const mirror = () => {
  for (const image of readTestImages()) {
    if (isMirrored(image)) continue;
    const { tagged, digest } = image;
    // The tag keeps the version listed; every pull is by digest.
    execFileSync(
      'docker',
      [
        'buildx',
        'imagetools',
        'create',
        '--tag',
        `${MIRROR}:${tagged.replace(/[/:]/g, '-')}`,
        `docker.io/${tagged.split(':')[0]}@${digest}`,
      ],
      { stdio: 'inherit' }
    );
    if (!isMirrored(image)) {
      throw new Error(`${MIRROR} does not hold ${tagged} by its digest`);
    }
  }
};

const COMMANDS = { select, mirror };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = COMMANDS[process.argv[2]];
  if (!command) {
    throw new Error('usage: node .github/scripts/testImages.mjs select|mirror');
  }
  command();
}
