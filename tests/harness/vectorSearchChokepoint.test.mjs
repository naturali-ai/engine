import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const filesMatching = (pattern) => {
  return fs
    .readdirSync(srcDir, { recursive: true })
    .filter((entry) => {
      return (
        entry.endsWith('.ts') &&
        pattern.test(
          stripComments(fs.readFileSync(path.join(srcDir, entry), 'utf-8'))
        )
      );
    })
    .sort();
};

/**
 * The planner does not price reading the vectors, so left to itself it walks
 * the index for a small selection, reading more and missing rows. A search that
 * writes its own distance skips the count that measures one whole.
 */
describe('vector search chokepoint', () => {
  test('only the vector search module writes a distance', () => {
    assert.deepEqual(filesMatching(/<=>|<->|<#>|cosine_distance/), [
      'lib/vectorSearch.ts',
    ]);
  });

  test('only the vector search module sets an index scan parameter', () => {
    assert.deepEqual(filesMatching(/hnsw\./), ['lib/vectorSearch.ts']);
  });
});
