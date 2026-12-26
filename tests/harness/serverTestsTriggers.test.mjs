import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { describe, test } from 'node:test';

import { ROOT, startedJobs } from './prWorkflow.mjs';

/**
 * A pull request that changes Markdown a server test reads runs the server
 * tests. A test reaches a file through a path relative to itself, so every
 * relative literal in the test sources is resolved; a directory brings its Markdown.
 */

const JOB = 'server-tests';
const PACKAGE = 'packages/server';
const TESTS = `${PACKAGE}/tests/unit`;

const TRACKED = execFileSync('git', ['ls-files', '-z'], {
  cwd: ROOT,
  encoding: 'utf-8',
  maxBuffer: 64 * 1024 * 1024,
})
  .split('\0')
  .filter(Boolean);

/** A package's own README and changelog, which no test reads. */
const isPackageNote = (file) => {
  return /^packages\/[^/]+\/(README|CHANGELOG)\.md$/.test(file);
};

/** The tracked files at `path`, a file or a directory. */
const filesAt = (path) => {
  return TRACKED.filter((file) => {
    return file === path || file.startsWith(`${path}/`);
  });
};

/**
 * The tracked files each `'./…'` or `'../…'` literal in the test sources names,
 * from its file or from the package (Jest's working directory); a glob from its base.
 */
const relativeReads = () => {
  const sources = TRACKED.filter((file) => {
    return file.startsWith(`${TESTS}/`) && /\.(c|m)?(j|t)s$/.test(file);
  });
  return sources.flatMap((source) => {
    const text = readFileSync(posix.join(ROOT, source), 'utf-8');
    return [...text.matchAll(/(['"`])(\.\.?\/[^'"`\n$]*)\1/g)].map((match) => {
      const literal = match[2].replace(/\/[^/]*\*.*$/, '');
      const files = [posix.dirname(source), PACKAGE]
        .map((base) => {
          return filesAt(posix.join(base, literal).replace(/\/$/, ''));
        })
        .find((found) => {
          return found.length > 0;
        });
      return files ?? [];
    });
  });
};

const serverTestsMarkdown = () => {
  const files = relativeReads()
    .flat()
    .filter((file) => {
      return file.endsWith('.md') && !isPackageNote(file);
    });
  return [...new Set(files)].sort();
};

describe('server tests CI triggers', () => {
  const markdown = serverTestsMarkdown();

  test('the scan finds the docs table the guardrail catalog test reads', () => {
    assert.ok(markdown.includes('packages/website/docs/modules/guardrails.md'));
  });

  test('a change to any Markdown a server test reads starts the server tests', () => {
    const skipped = markdown.filter((file) => {
      return !startedJobs({ files: [file] }).includes(JOB);
    });
    assert.deepEqual(skipped, []);
  });

  test('other Markdown skips the server tests', () => {
    const others = TRACKED.filter((file) => {
      return file.endsWith('.md') && !markdown.includes(file);
    });
    assert.ok(others.includes('packages/website/docs/modules/agents.md'));
    assert.ok(!startedJobs({ files: others }).includes(JOB));
  });
});
