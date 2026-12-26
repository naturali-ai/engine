import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';

/**
 * A script or config file a workflow names decides that workflow's verdict.
 * Under `.github/` it needs a code owner's approval (CODEOWNERS); elsewhere it
 * needs none, so each one is listed here.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const { load } = createRequire(join(ROOT, 'packages/server/package.json'))(
  'js-yaml'
);

const OUTSIDE_GITHUB = [
  'packages/cli/tests/unit/jest.config.ts',
  'packages/server/tests/unit/jest.config.ts',
  'scripts/mergeCoverage.mjs',
  'tests/compose-test.sh',
  'tests/unit/jest.config.ts',
  'tests/unit/tests/lib/naturaliEngineToolsIamActionContract.test.ts',
  'tests/unit/tests/rest/actorTokens.test.ts',
];

/** Any path to a script, however the command runs it. */
const SCRIPT = /[\w./-]+\.(?:[cm]?[jt]sx?|sh|py)\b/g;

const scriptsOutsideGithub = ({ run = '', 'working-directory': cwd = '' }) => {
  return (run.match(SCRIPT) ?? [])
    .map((script) => {
      return join(cwd, script);
    })
    .filter((script) => {
      return !script.startsWith('.github/');
    });
};

/** Every step of every workflow and local action. */
const steps = globSync('.github/{workflows/*,actions/*/action}.{yml,yaml}', {
  cwd: ROOT,
}).flatMap((file) => {
  const { jobs, runs } = load(readFileSync(join(ROOT, file), 'utf-8'));
  return Object.values(jobs ?? { runs }).flatMap((job) => {
    return job.steps;
  });
});

describe('scripts a workflow runs', () => {
  test('the list names each one outside .github/, and nothing else', () => {
    const named = new Set(steps.flatMap(scriptsOutsideGithub));
    assert.deepEqual([...named].sort(), OUTSIDE_GITHUB);
  });

  for (const run of [
    'node scripts/a.mjs --flag',
    'node --env-file .env scripts/a.mjs',
    'node "scripts/a.mjs"',
    'echo "$(node scripts/a.mjs)"',
    'node "$GITHUB_WORKSPACE/scripts/a.mjs"',
    'node .github/../scripts/a.mjs',
    './scripts/a.mjs',
  ]) {
    test(`\`${run}\` names a script`, () => {
      const [script] = scriptsOutsideGithub({ run });
      assert.match(script, /\bscripts\/a\.mjs$/);
    });
  }

  test('a path is read from the directory of its step', () => {
    assert.deepEqual(
      scriptsOutsideGithub({ run: 'node a.mjs', 'working-directory': 'tools' }),
      ['tools/a.mjs']
    );
  });

  test('a script under .github/ needs no entry', () => {
    assert.deepEqual(
      scriptsOutsideGithub({ run: 'node .github/scripts/a.mjs' }),
      []
    );
  });
});
