import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

/**
 * A quota row is inserted only by `insertUniqueQuota`, which checks its
 * identity and inserts under the owner's lock, so concurrent creates of one
 * quota never both pass the conflict check.
 */
test('a quota row is inserted only by insertUniqueQuota', () => {
  const writers = fs
    .readdirSync(srcDir, { recursive: true })
    .filter((entry) => {
      return (
        entry.endsWith('.ts') &&
        /\bQuota\.(create|bulkCreate|upsert|findOrCreate)\(/.test(
          stripComments(fs.readFileSync(path.join(srcDir, entry), 'utf-8'))
        )
      );
    })
    .sort();
  assert.deepEqual(writers, ['lib/quotaCreation.ts']);
});
