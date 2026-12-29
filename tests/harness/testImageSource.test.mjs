import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  globSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { MIRROR, readTestImages } from '../../.github/scripts/testImages.mjs';
import { readYaml, ROOT } from './prWorkflow.mjs';

/**
 * Docker Hub limits the pulls of an account and of an IP, and CI shares both.
 * So a job that starts a container takes its images from `MIRROR`, by the
 * digests of `.github/testImages.json`, through `SOURCE_ACTION`. Every `run`
 * step is classified: one this file does not recognise fails, so a new command
 * states whether it starts a container.
 */

const SOURCE_ACTION = './.github/actions/test-images';
const PULL_TOKEN = '${{ secrets.DOCKERHUB_PULL_TOKEN }}';
const PULL_PERMISSIONS = { contents: 'read', packages: 'read' };
/** Pulls the published release, which only Docker Hub holds. */
const PULLS_RELEASE = 'pr.yml: previous-release-smoke';
const IMAGES = readTestImages();

const JOBS = ['pr.yml', 'nightly.yml', 'warm-caches.yml'].flatMap((file) => {
  const { jobs } = readYaml({ file: `.github/workflows/${file}` });
  return Object.entries(jobs).map(([id, job]) => {
    return { name: `${file}: ${id}`, job };
  });
});

/** Steps that start a container. */
const STARTS_CONTAINER = [
  // `@naturali/engine-postgresdb`'s tests start one in their globalSetup.
  /^\.: (?:.*\n)*pnpm turbo run test\b/,
  // The server's Jest configs, unit and eval, share one globalSetup.
  /^\.: pnpm --filter @naturali\/engine-server (exec jest|run test:heap|eval:knowledge)\b/,
  /^\.: pnpm run smoke-tests(:previous-release)?$/,
  /^\.: bash tests\/compose-test\.sh /,
];

/** Steps that start none. */
const STARTS_NONE = [
  /^\.: pnpm install --frozen-lockfile( --ignore-scripts)?$/,
  /^\.: pnpm run (docs-lint|test:harness)$/,
  /^\.: pnpm turbo run build --filter='?[^']+'?$/,
  /^\.: node \.github\/scripts\/\w+\.mjs\b/,
  /^\.: git rev-parse /,
  /^\.: tar -cf /,
  /^\.: docker compose -f \S+ (logs|down) /,
  /^\.: for result in /,
  // The CLI's tests reach no database.
  /^packages\/cli: pnpm exec jest /,
];

const classify = (step) => {
  const subject = `${step['working-directory'] ?? '.'}: ${step.run.trim()}`;
  if (
    STARTS_CONTAINER.some((pattern) => {
      return pattern.test(subject);
    })
  ) {
    return 'starts';
  }
  if (
    STARTS_NONE.some((pattern) => {
      return pattern.test(subject);
    })
  ) {
    return 'none';
  }
  throw new Error(`unclassified step: ${subject}`);
};

/** The index of the first step that pulls an image, or -1. */
const firstPull = (job) => {
  if (job.services || job.container) return 0;
  return job.steps.findIndex((step) => {
    if (step.uses) return step.uses.startsWith('docker://');
    return classify(step) === 'starts';
  });
};

const [MAIN_LOGIN] = Object.values(
  readYaml({ file: '.github/workflows/main.yml' }).jobs
).flatMap((job) => {
  return (job.steps ?? []).filter((step) => {
    return step.uses?.startsWith('docker/login-action@');
  });
});

const PULLING = JOBS.filter(({ job }) => {
  return firstPull(job) !== -1;
});

const sourceStep = (job) => {
  return job.steps.findIndex((step) => {
    return step.uses === SOURCE_ACTION;
  });
};

describe('the images of a test job', () => {
  test('a job points at the mirror before it pulls', () => {
    assert.ok(PULLING.length > 0);
    assert.deepEqual(
      PULLING.filter(({ job }) => {
        const source = sourceStep(job);
        return source === -1 || source > firstPull(job);
      }).map(({ name }) => {
        return name;
      }),
      []
    );
  });

  test('a job may read the mirror, and falls back on the pull token', () => {
    for (const { name, job } of PULLING) {
      const { 'needs-docker-hub': needsHub, ...login } =
        job.steps[sourceStep(job)].with;
      assert.deepEqual(job.permissions, PULL_PERMISSIONS, name);
      assert.deepEqual(
        login,
        { username: MAIN_LOGIN.with.username, password: PULL_TOKEN },
        name
      );
      assert.equal(needsHub, name === PULLS_RELEASE ? 'true' : undefined, name);
    }
  });

  test('the action signs in to Docker Hub only for what the mirror lacks', () => {
    const { steps } = readYaml({
      file: `${SOURCE_ACTION.slice(2)}/action.yml`,
    }).runs;
    const [mirror, select, hub, ...others] = steps;

    assert.deepEqual(others, []);
    assert.equal(mirror.uses, MAIN_LOGIN.uses);
    assert.equal(mirror['continue-on-error'], true);
    assert.deepEqual(mirror.with, {
      registry: MIRROR.split('/')[0],
      username: '${{ github.actor }}',
      password: '${{ github.token }}',
    });
    assert.equal(select.id, 'select');
    assert.equal(select.run, 'node .github/scripts/testImages.mjs select');
    assert.equal(hub.uses, MAIN_LOGIN.uses);
    assert.equal(
      hub.if,
      "inputs.password != '' && (inputs.needs-docker-hub == 'true' || steps.select.outputs.missing == 'true')"
    );
  });
});

describe('who writes the mirror', () => {
  const jobs = globSync('.github/workflows/*.{yml,yaml}', {
    cwd: ROOT,
  }).flatMap((file) => {
    const workflow = readYaml({ file });
    return Object.entries(workflow.jobs).map(([id, job]) => {
      return { name: `${file.split('/').at(-1)}: ${id}`, job, on: workflow.on };
    });
  });

  // Without `permissions`, a job holds the repository's default token.
  test('every job states its permissions', () => {
    assert.deepEqual(
      jobs
        .filter(({ job }) => {
          return typeof job.permissions !== 'object' || !job.permissions;
        })
        .map(({ name }) => {
          return name;
        }),
      []
    );
  });

  test('one job may write packages, and it runs on main only', () => {
    const writers = jobs.filter(({ job }) => {
      return job.permissions?.packages === 'write';
    });
    assert.deepEqual(
      writers.map(({ name }) => {
        return name;
      }),
      ['mirror-test-images.yml: mirror-test-images']
    );

    const [{ on }] = writers;
    assert.deepEqual(Object.keys(on), ['push']);
    assert.deepEqual(on.push.branches, ['main']);
    assert.ok(on.push.paths.includes('.github/testImages.json'));
  });
});

const TAGGED = Object.fromEntries(
  IMAGES.map(({ variable, tagged }) => {
    return [variable, tagged];
  })
);
/** `${VARIABLE:-image}` of the pin, so a run without CI's variables pulls it. */
const SUBSTITUTION = /^\$\{(\w+):-([^}]+)\}$/;

const SERVICES = globSync('tests/docker-compose.*.yml', { cwd: ROOT }).flatMap(
  (file) => {
    return Object.values(readYaml({ file }).services);
  }
);
const BUILT = SERVICES.filter(({ build }) => {
  return build;
});

describe('the images the stacks run', () => {
  test('every compose service runs a pinned image or one it builds', () => {
    const built = BUILT.map(({ image }) => {
      return image;
    });
    const pulled = SERVICES.map(({ image }) => {
      return image;
    }).filter((image) => {
      return image && !built.includes(image);
    });

    assert.ok(pulled.length > 0);
    for (const image of pulled) {
      const [, variable, fallback] = image.match(SUBSTITUTION) ?? [];
      assert.ok(variable, `${image} is not \${VARIABLE:-image}`);
      assert.equal(fallback, TAGGED[variable], variable);
    }
  });

  test('every base image of the Dockerfile is a pinned one compose hands it', () => {
    const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf-8');
    const args = Object.fromEntries(
      [...dockerfile.matchAll(/^ARG (\w+)=(\S+)$/gm)].map((match) => {
        return [match[1], match[2]];
      })
    );
    const bases = [
      ...dockerfile.matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)/gim),
    ].map((match) => {
      return match[1].match(/^\$\{(\w+)\}$/)?.[1] ?? match[1];
    });

    assert.ok(bases.length > 0);
    for (const base of bases) {
      assert.ok(TAGGED[base], `${base} is not in testImages.json`);
      assert.equal(args[base], TAGGED[base]);
    }

    assert.ok(BUILT.length > 0);
    for (const { build } of BUILT) {
      // An entry without a value is the environment's, else the default.
      assert.deepEqual(build.args, [...new Set(bases)]);
    }
  });
});

describe('the images the unit suites run', () => {
  test('the test database and its reaper are pinned', () => {
    const starter = readFileSync(
      join(ROOT, 'packages/postgresdb/tests/unit/testPostgres.ts'),
      'utf-8'
    );
    assert.equal(
      starter.match(/process\.env\.PGVECTOR_IMAGE \|\| '([^']+)'/)?.[1],
      TAGGED.PGVECTOR_IMAGE
    );

    const reaper = readFileSync(
      createRequire(join(ROOT, 'packages/postgresdb/package.json')).resolve(
        'testcontainers/build/reaper/reaper'
      ),
      'utf-8'
    );
    assert.equal(
      reaper.match(/"(testcontainers\/ryuk:[^"]+)"/)?.[1],
      TAGGED.RYUK_CONTAINER_IMAGE
    );
    assert.match(reaper, /process\.env\.RYUK_CONTAINER_IMAGE/);
  });

  // Turbo's strict mode hides an unlisted variable from a task.
  test('turbo hands the test tasks the variables they read', () => {
    assert.deepEqual(readYaml({ file: 'turbo.json' }).globalPassThroughEnv, [
      'PGVECTOR_IMAGE',
      'RYUK_CONTAINER_IMAGE',
    ]);
  });
});

/** Runs the script with a `docker` whose mirror holds the digests of `held`. */
const run = ({ command, held, broken = false }) => {
  const dir = mkdtempSync(join(tmpdir(), 'test-images-'));
  const files = {
    calls: join(dir, 'calls'),
    env: join(dir, 'env'),
    held: join(dir, 'held'),
    output: join(dir, 'output'),
  };
  writeFileSync(files.held, held.join('\n'));
  writeFileSync(files.calls, '');
  writeFileSync(files.env, '');
  writeFileSync(files.output, '');
  const docker = join(dir, 'docker');
  writeFileSync(
    docker,
    `#!/bin/bash
echo "$*" >> '${files.calls}'
last="\${@: -1}"
if [ "$3" = inspect ]; then grep -qx "\${last#*@}" '${files.held}'; exit; fi
${broken ? 'exit 1' : `echo >> '${files.held}'; echo "\${last#*@}" >> '${files.held}'`}
`
  );
  chmodSync(docker, 0o755);
  const { status, stdout } = spawnSync(
    process.execPath,
    [join(ROOT, '.github/scripts/testImages.mjs'), command],
    {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_ENV: files.env,
        GITHUB_OUTPUT: files.output,
      },
      encoding: 'utf-8',
    }
  );
  return {
    status,
    stdout,
    calls: readFileSync(files.calls, 'utf-8').trim().split('\n'),
    env: readFileSync(files.env, 'utf-8').trim(),
    output: readFileSync(files.output, 'utf-8').trim(),
  };
};

const DIGESTS = IMAGES.map(({ digest }) => {
  return digest;
});

describe('testImages.mjs', () => {
  test('every image is pinned by tag and digest', () => {
    assert.ok(IMAGES.length > 0);
    for (const { variable, tagged: image, digest } of IMAGES) {
      assert.match(variable, /^[A-Z_]+_IMAGE$/);
      assert.match(image, /^[\w./-]+:[\w.-]+$/);
      assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    }
  });

  test('select points every image the mirror holds at it, by digest', () => {
    const { status, env, output } = run({ command: 'select', held: DIGESTS });
    assert.equal(status, 0);
    assert.deepEqual(
      env.split('\n'),
      IMAGES.map(({ variable, digest }) => {
        return `${variable}=${MIRROR}@${digest}`;
      })
    );
    assert.equal(output, 'missing=false');
  });

  test('select leaves an image the mirror lacks on Docker Hub, and says so', () => {
    const [absent, ...held] = IMAGES;
    const { status, stdout, env, output } = run({
      command: 'select',
      held: held.map(({ digest }) => {
        return digest;
      }),
    });
    assert.equal(status, 0);
    assert.doesNotMatch(env, new RegExp(`^${absent.variable}=`, 'm'));
    assert.equal(env.split('\n').length, held.length);
    assert.match(stdout, new RegExp(`::warning::.*${absent.tagged}`));
    assert.equal(output, 'missing=true');
  });

  test('mirror copies by digest only what the mirror lacks', () => {
    const [absent, ...held] = IMAGES;
    const { status, calls } = run({
      command: 'mirror',
      held: held.map(({ digest }) => {
        return digest;
      }),
    });
    assert.equal(status, 0);
    const copies = calls.filter((call) => {
      return !call.includes(' inspect ');
    });
    assert.deepEqual(copies, [
      `buildx imagetools create --tag ${MIRROR}:${absent.tagged.replace(/[/:]/g, '-')} docker.io/${absent.tagged.split(':')[0]}@${absent.digest}`,
    ]);
  });

  test('mirror fails when a copy does', () => {
    assert.notEqual(
      run({ command: 'mirror', held: [], broken: true }).status,
      0
    );
  });
});
