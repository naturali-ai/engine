import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, test } from 'node:test';

import { ROOT, startedJobs } from './prWorkflow.mjs';

/**
 * Docs Lint resolves no link, anchor or MDX import: only the Docusaurus build
 * does. A Markdown-only pull request skips Build and Test, so the Markdown the
 * site renders starts the site build alone.
 */

const JOB = 'website-build';
const WEBSITE = 'packages/website';

const TRACKED_MARKDOWN = execFileSync(
  'git',
  ['ls-files', '-z', '*.md', '*.mdx'],
  { cwd: ROOT, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 }
)
  .split('\0')
  .filter(Boolean);

/** The package's own README and changelog, which the site never renders. */
const isPackageNote = (file) => {
  return /^packages\/website\/(README|CHANGELOG)\.md$/.test(file);
};

const RENDERED = TRACKED_MARKDOWN.filter((file) => {
  return file.startsWith(`${WEBSITE}/`) && !isPackageNote(file);
});

describe('website build CI triggers', () => {
  test('the rendered Markdown holds the docs and the pages', () => {
    for (const file of [
      `${WEBSITE}/docs/introduction.md`,
      `${WEBSITE}/docs/tutorials/permissions.md`,
      `${WEBSITE}/src/pages/about.md`,
    ]) {
      assert.ok(RENDERED.includes(file), file);
    }
  });

  test('a change to any rendered Markdown file builds the site', () => {
    const skipped = RENDERED.filter((file) => {
      return !startedJobs({ files: [file] }).includes(JOB);
    });
    assert.deepEqual(skipped, []);
  });

  test('a docs page starts the site build and no other heavy job', () => {
    assert.deepEqual(
      startedJobs({ files: [`${WEBSITE}/docs/introduction.md`] }),
      [
        'changes',
        'docs-lint',
        JOB,
        'release-lockfile',
        'release-changelog',
        'all-checks',
      ]
    );
  });

  test('Markdown the site does not render builds nothing', () => {
    const others = TRACKED_MARKDOWN.filter((file) => {
      return !RENDERED.includes(file);
    });
    assert.ok(others.includes('.claude/rules/tests.md'));
    assert.ok(others.includes(`${WEBSITE}/README.md`));
    assert.deepEqual(startedJobs({ files: others }), [
      'changes',
      'docs-lint',
      'release-lockfile',
      'release-changelog',
      'all-checks',
    ]);
  });

  test('a code change leaves the site to Build and Test', () => {
    const jobs = startedJobs({
      files: [`${WEBSITE}/docs/introduction.md`, `${WEBSITE}/package.json`],
    });
    assert.ok(jobs.includes('build-and-test'));
    assert.ok(!jobs.includes(JOB));
  });
});
