import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';

/**
 * A dependency's install or build script runs with every credential its job
 * holds, and a tag such as `@v6` can be moved to other code. So every action
 * is pinned to a commit, and a job that holds a publishing credential runs
 * nothing but the actions, action inputs and commands listed here. The image
 * build of `publish-docker` does run dependency code, inside BuildKit: the
 * inputs listed for it hand that build no secret.
 *
 * The workflows are read as parsed YAML, and what may hold is listed: a key
 * nothing here lists fails, however it is spelled.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const { load } = createRequire(join(ROOT, 'packages/server/package.json'))(
  'js-yaml'
);
const read = (file) => {
  return readFileSync(`${ROOT}${file}`, 'utf-8');
};

const WORKFLOWS = globSync('.github/workflows/*.{yml,yaml}', { cwd: ROOT }).map(
  (file) => {
    return { file, ...load(read(file)) };
  }
);
const LOCAL_ACTIONS = globSync('.github/actions/*/action.{yml,yaml}', {
  cwd: ROOT,
}).map((file) => {
  return load(read(file));
});

const jobs = WORKFLOWS.flatMap(({ jobs: byName }) => {
  return Object.entries(byName).map(([name, job]) => {
    return { name, job };
  });
});

/** Every step of every workflow and local action. */
const steps = [
  ...jobs.flatMap(({ job }) => {
    return job.steps;
  }),
  ...LOCAL_ACTIONS.flatMap((action) => {
    return action.runs.steps;
  }),
];

const grantsPublishing = (permissions) => {
  return (
    typeof permissions === 'string' ||
    permissions?.['id-token'] === 'write' ||
    permissions?.packages === 'write'
  );
};

/**
 * Secrets that publish nothing: `DOCKERHUB_PULL_TOKEN` is a read-only Docker
 * Hub token. Any other mention of `secrets` is a publishing credential.
 */
const PULL_ONLY_SECRETS = /\bsecrets\.DOCKERHUB_PULL_TOKEN\b/gi;

const namesSecret = (value) => {
  return /\bsecrets\b/i.test(
    JSON.stringify(value).replace(PULL_ONLY_SECRETS, '')
  );
};

const publishing = jobs.filter(({ job }) => {
  return grantsPublishing(job.permissions) || namesSecret(job);
});

/** The actions a job that can publish may use, each with its inputs. */
const ACTIONS = {
  'actions/checkout': [],
  'pnpm/action-setup': [],
  'actions/setup-node': ['node-version', 'registry-url'],
  'actions/download-artifact': ['name', 'path'],
  'aws-actions/configure-aws-credentials': ['aws-region', 'role-to-assume'],
  'docker/login-action': ['registry', 'username', 'password'],
  'docker/setup-qemu-action': [],
  'docker/setup-buildx-action': [],
  'docker/metadata-action': ['images', 'tags'],
  'docker/build-push-action': [
    'context',
    'target',
    'platforms',
    'push',
    'tags',
    'provenance',
    'sbom',
  ],
  'actions/attest-build-provenance': ['subject-name', 'subject-digest'],
};

/** Every command a job that can publish may run, verbatim. */
const COMMANDS = [
  'pnpm install --frozen-lockfile --ignore-scripts --prod --filter @naturali/engine-cli...',
  'pnpm --filter @naturali/engine-sdk publish --no-git-checks --ignore-scripts',
  'pnpm --filter @naturali/engine-cli publish --no-git-checks --ignore-scripts',
  'aws s3 sync packages/website/build/ s3://naturali-engine-site-286273777423/engine/ --delete',
  "aws cloudfront create-invalidation --distribution-id E2YQXAL53TBNE6 --paths '/engine/*'",
  'node .github/scripts/testImages.mjs mirror',
];

const JOB_KEYS = [
  'name',
  'needs',
  'runs-on',
  'timeout-minutes',
  'permissions',
  'steps',
];
const STEP_KEYS = ['name', 'id', 'uses', 'with', 'run'];

const unlisted = ({ keys, listed }) => {
  return keys.filter((key) => {
    return !listed.includes(key);
  });
};

/** What a step holds beyond a listed action, its inputs and listed commands. */
const strayInStep = (step) => {
  const [action] = (step.uses ?? '').split('@');
  const commands = (step.run ?? '').split('\n').map((line) => {
    return line.trim();
  });

  return [
    ...unlisted({ keys: Object.keys(step), listed: STEP_KEYS }),
    ...(step.uses && !ACTIONS[action] ? [step.uses] : []),
    ...unlisted({
      keys: Object.keys(step.with ?? {}),
      listed: ACTIONS[action] ?? [],
    }),
    ...unlisted({ keys: commands.filter(Boolean), listed: COMMANDS }),
  ];
};

const stray = publishing.flatMap(({ name, job }) => {
  return [
    ...unlisted({ keys: Object.keys(job), listed: JOB_KEYS }),
    ...job.steps.flatMap(strayInStep),
  ].map((item) => {
    return `${name}: ${item}`;
  });
});

describe('publishing credentials', () => {
  test('every action is pinned to a commit, with its version beside it', () => {
    const external = steps
      .map((step) => {
        return step.uses;
      })
      .filter((uses) => {
        return uses && !uses.startsWith('./');
      });

    assert.ok(external.length > 0);
    assert.deepEqual(
      external.filter((uses) => {
        return !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(uses);
      }),
      []
    );

    const pins = WORKFLOWS.flatMap(({ file }) => {
      return read(file).match(/@[0-9a-f]{40}.*$/gm) ?? [];
    });
    assert.deepEqual(
      pins.filter((pin) => {
        return !/^@[0-9a-f]{40} # v\d/.test(pin);
      }),
      []
    );
  });

  test('only the read-only pull token is not a publishing credential', () => {
    const job = (password) => {
      return { steps: [{ with: { password } }] };
    };

    assert.equal(
      namesSecret(job('${{ secrets.DOCKERHUB_PULL_TOKEN }}')),
      false
    );
    assert.equal(namesSecret(job('${{ secrets.DOCKERHUB_TOKEN }}')), true);
    assert.equal(
      namesSecret(job('${{ secrets.DOCKERHUB_PULL_TOKEN_RW }}')),
      true
    );
    assert.equal(namesSecret(job('${{ toJSON(secrets) }}')), true);
  });

  test('only the publishing jobs hold a publishing credential', () => {
    assert.deepEqual(
      publishing.map(({ name }) => {
        return name;
      }),
      ['release', 'publish-docker', 'mirror-test-images']
    );
  });

  /**
   * A permission, variable or shell set for a whole workflow reaches every
   * job in it.
   */
  test('a workflow sets nothing for all of its jobs', () => {
    for (const { file, jobs: ignored, ...header } of WORKFLOWS) {
      assert.deepEqual(
        unlisted({
          keys: Object.keys(header),
          listed: ['name', 'on', 'concurrency'],
        }),
        [],
        file
      );
      assert.ok(!namesSecret(header), file);
    }
  });

  test('a job that can publish runs only listed actions and commands', () => {
    assert.deepEqual(stray, []);
    assert.ok(
      COMMANDS.every((command) => {
        return (
          !/\b(?:pnpm|npm)\b/.test(command) ||
          command.includes('--ignore-scripts')
        );
      })
    );
  });
});

describe('the build handed to release', () => {
  /**
   * `release` publishes what it downloads: a path missing from the upload is a
   * package or a site published without its build.
   */
  test('release receives every build it publishes', () => {
    const artifact = ({ job, action }) => {
      return jobs
        .find(({ name }) => {
          return name === job;
        })
        .job.steps.find(({ uses }) => {
          return uses?.startsWith(action);
        }).with;
    };
    const uploaded = artifact({
      job: 'build-release',
      action: 'actions/upload-artifact@',
    });
    const downloaded = artifact({
      job: 'release',
      action: 'actions/download-artifact@',
    });

    assert.deepEqual(uploaded.path.trim().split('\n'), [
      'packages/sdk/dist',
      'packages/cli/dist',
      'packages/website/build',
    ]);
    assert.equal(uploaded['if-no-files-found'], 'error');
    assert.equal(uploaded['include-hidden-files'], true);
    // An upload is rooted at the paths' common directory.
    assert.deepEqual(downloaded, { name: uploaded.name, path: 'packages' });
  });
});
