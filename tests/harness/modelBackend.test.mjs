import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';

/**
 * Pull requests and the merge queue test against the deterministic stub, the
 * nightly run against real Ollama. Both run the same stacks and scripts, so
 * the model backend is the only difference: `MODEL_BACKEND` adds
 * `docker-compose.ollama.yml` to the stack and nothing else.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const { load } = createRequire(join(ROOT, 'packages/server/package.json'))(
  'js-yaml'
);
const yaml = (file) => {
  return load(readFileSync(`${ROOT}${file}`, 'utf-8'));
};

const STACKS = [
  'tests/docker-compose.smoke.yml',
  'tests/docker-compose.tutorials.yml',
];
const OLLAMA_OVERRIDE = 'tests/docker-compose.ollama.yml';
const BACKEND_URL = 'http://model-backend:11434';
const PR = yaml('.github/workflows/pr.yml');
const NIGHTLY = yaml('.github/workflows/nightly.yml');
const SETUP_OLLAMA = './.github/actions/setup-ollama';

const uses = (job, action) => {
  return job.steps.some((step) => {
    return step.uses === action;
  });
};

/** The steps that run a suite, each with the backend its job selects. */
const suiteRuns = (job) => {
  return job.steps
    .filter(({ run }) => {
      return /pnpm run smoke-tests$|compose-test\.sh/.test(run ?? '');
    })
    .map(({ run, env }) => {
      return { run, backend: env?.MODEL_BACKEND, shard: env?.TUTORIAL_SHARD };
    });
};

describe('the stacks of a pull request', () => {
  for (const file of STACKS) {
    const { services } = yaml(file);

    test(`${file} starts no real model`, () => {
      const real = Object.entries(services).filter(([, service]) => {
        return /ollama\/ollama|\.ollama/.test(JSON.stringify(service));
      });
      assert.deepEqual(real, []);
      assert.match(services['model-backend'].command[1], /modelStub\.mjs$/);
    });

    test(`${file} reaches the model only through model-backend`, () => {
      const urls = Object.values(services)
        .flatMap(({ environment = {} }) => {
          return [environment.OLLAMA_BASE_URL, environment.OLLAMA_URL];
        })
        .filter(Boolean);
      assert.ok(urls.length > 0);
      assert.deepEqual([...new Set(urls)], [BACKEND_URL]);
    });

    test(`${file} mounts files that exist`, () => {
      for (const volume of services['model-backend'].volumes) {
        const source = resolve(ROOT, 'tests', volume.split(':')[0]);
        assert.ok(existsSync(source), source);
      }
    });
  }
});

describe('the real backend', () => {
  test('replaces the stub by the shim in front of Ollama', () => {
    const { services } = yaml(OLLAMA_OVERRIDE);
    assert.deepEqual(Object.keys(services).sort(), ['model-backend', 'ollama']);
    assert.match(
      services['model-backend'].command[1],
      /ollamaToolChoiceProxy\.mjs$/
    );
    assert.equal(
      services['model-backend'].environment.OLLAMA_UPSTREAM_URL,
      'http://ollama:11434'
    );
    assert.match(services.ollama.image, /^\$\{OLLAMA_IMAGE:-ollama\/ollama:\d/);
  });

  const docker = spawnSync('docker', ['compose', 'version']).status === 0;

  for (const stack of STACKS) {
    for (const files of [[stack], [stack, OLLAMA_OVERRIDE]]) {
      test(
        `${files.join(' + ')} resolves`,
        { skip: !docker && 'no docker compose here' },
        () => {
          const { status, stderr } = spawnSync(
            'docker',
            [
              'compose',
              ...files.flatMap((file) => {
                return ['-f', file];
              }),
              'config',
              '--quiet',
            ],
            { cwd: ROOT, encoding: 'utf-8' }
          );
          assert.equal(status, 0, stderr);
        }
      );
    }
  }
});

describe('the workflows', () => {
  const suites = ['smoke-test', 'tutorials-test'];

  test('only the nightly run sets Ollama up', () => {
    const users = readdirSync(join(ROOT, '.github/workflows')).filter(
      (file) => {
        return readFileSync(
          join(ROOT, '.github/workflows', file),
          'utf-8'
        ).includes(SETUP_OLLAMA);
      }
    );
    assert.deepEqual(users, ['nightly.yml']);
  });

  test('a pull request runs both suites on the stub', () => {
    for (const name of suites) {
      const job = PR.jobs[name];
      assert.deepEqual(
        suiteRuns(job).map(({ backend }) => {
          return backend;
        }),
        [undefined],
        name
      );
    }
  });

  test('the nightly run is the same suites on real Ollama', () => {
    assert.ok(NIGHTLY.on.schedule.length > 0);
    assert.ok('workflow_dispatch' in NIGHTLY.on);
    assert.deepEqual(Object.keys(NIGHTLY.jobs).sort(), suites);

    for (const name of suites) {
      const [nightly, pr] = [NIGHTLY.jobs[name], PR.jobs[name]];
      assert.ok(uses(nightly, SETUP_OLLAMA), name);
      assert.deepEqual(nightly.strategy, pr.strategy, name);
      assert.deepEqual(
        suiteRuns(nightly),
        suiteRuns(pr).map((run) => {
          return { ...run, backend: 'ollama' };
        }),
        name
      );
    }
  });

  test('the nightly run can only read the repository and its images', () => {
    for (const { permissions } of Object.values(NIGHTLY.jobs)) {
      assert.deepEqual(permissions, { contents: 'read', packages: 'read' });
    }
  });
});
