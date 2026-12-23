import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const srcDir = fileURLToPath(
  new URL('../../packages/server/src', import.meta.url)
);

const CREATE = /\bDecision\.(create|bulkCreate|findOrCreate|upsert)\(/;

/** A decision written elsewhere would hold a deadline nothing expires. */
test('every decision is created by insertDecision, with the item that expires it', () => {
  const writers = fs
    .readdirSync(srcDir, { recursive: true })
    .filter((entry) => {
      return entry.endsWith('.ts');
    })
    .filter((entry) => {
      const text = fs.readFileSync(path.join(srcDir, entry), 'utf-8');
      return CREATE.test(stripComments(text));
    });
  assert.deepEqual(writers, [path.join('lib', 'decisionWrites.ts')]);
});
