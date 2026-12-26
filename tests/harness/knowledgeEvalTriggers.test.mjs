import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { ROOT, startedJobs } from './prWorkflow.mjs';

const GOLDEN_PATH = 'packages/server/tests/eval/knowledge/golden.json';

/**
 * The retrieval eval seeds part of its corpus from the module docs, so editing
 * one of those sections moves the numbers. `changes` filters on `!**` + `/*.md`,
 * so a Markdown-only PR reports `code: false` and skips the eval — and
 * `main.yml` has no eval job to catch it afterwards. The drift would land
 * silently and fail the next unrelated code PR.
 *
 * These lock the two halves that keep that from happening: the fixtures stay
 * inside one directory, and the job triggers on that directory.
 */

/** Every `source` the golden set seeds from a doc. */
const citedSources = () => {
  const golden = JSON.parse(readFileSync(`${ROOT}${GOLDEN_PATH}`, 'utf-8'));
  const sources = new Set();

  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (typeof node.source === 'string') sources.add(node.source);
    for (const value of Object.values(node)) walk(value);
  };

  walk(golden.corpus);
  return [...sources];
};

describe('knowledge eval CI triggers', () => {
  test('every doc-seeded fixture lives under the module docs directory', () => {
    const stray = citedSources().filter((source) => {
      return !source.startsWith('packages/website/docs/modules/');
    });

    assert.deepEqual(
      stray,
      [],
      'a fixture outside packages/website/docs/modules/ escapes the CI filter'
    );
  });

  test('a change to any cited doc triggers the knowledge-eval job', () => {
    const unguarded = citedSources().filter((source) => {
      return !startedJobs({ files: [source] }).includes('knowledge-eval');
    });

    assert.deepEqual(unguarded, [], 'editing these skips the eval');
  });
});

describe('knowledge eval artifacts', () => {
  test('the generated report is gitignored', () => {
    const report = 'packages/server/tests/eval/knowledge/report.json';

    const ignored = (() => {
      try {
        execFileSync('git', ['check-ignore', report], { cwd: ROOT });
        return true;
      } catch {
        return false;
      }
    })();

    assert.ok(ignored, `${report} is written by every local eval run`);
  });
});
