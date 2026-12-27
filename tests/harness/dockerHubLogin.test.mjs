import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { PR, readYaml } from './prWorkflow.mjs';

/**
 * An anonymous pull from Docker Hub is rate limited per runner IP, so a job
 * that starts a container signs in first, with the credentials `main.yml`
 * uses. Every `run` step of `pr.yml` is classified: one this file does not
 * recognise fails, so a new command states whether it starts a container.
 */

const LOGIN_ACTION = './.github/actions/docker-hub-login';

/** Steps that start a container whose image comes from Docker Hub. */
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
  throw new Error(`unclassified pr.yml step: ${subject}`);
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

const isLogin = (step) => {
  return step.uses === LOGIN_ACTION;
};

describe('Docker Hub login in pr.yml', () => {
  test('main.yml signs in to Docker Hub', () => {
    assert.ok(MAIN_LOGIN, 'no docker/login-action step in main.yml');
  });

  test('a job signs in, with main.yml credentials, before it pulls', () => {
    const unsigned = Object.entries(PR.jobs).flatMap(([id, job]) => {
      const pull = firstPull(job);
      if (pull === -1) return [];
      const login = job.steps.findIndex(isLogin);
      if (login === -1 || login > pull) return [id];
      assert.deepEqual(
        job.steps[login].with,
        {
          username: MAIN_LOGIN.with.username,
          password: MAIN_LOGIN.with.password,
        },
        `${id} signs in with other credentials than main.yml`
      );
      return [];
    });

    assert.deepEqual(unsigned, []);
  });

  test('the login step is skipped only when the secret is absent', () => {
    const action = readYaml({ file: `${LOGIN_ACTION.slice(2)}/action.yml` });
    const login = action.runs.steps.find((step) => {
      return step.uses?.startsWith('docker/login-action@');
    });

    assert.equal(login.uses, MAIN_LOGIN.uses);
    assert.equal(login.if, "inputs.password != ''");
  });
});
