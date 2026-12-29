import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { patternMatches, startedJobs } from './prWorkflow.mjs';
import { stackInputs, TRACKED } from './stackInputs.mjs';

/**
 * A pull request that changes a file the tutorials run reads runs it
 * (`stackInputs.mjs` finds them).
 */

const JOB = 'tutorials-test';
const TUTORIALS = 'packages/website/docs/tutorials';

describe('tutorials CI triggers', () => {
  const inputs = stackInputs({ job: JOB });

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
      'release-changelog',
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
