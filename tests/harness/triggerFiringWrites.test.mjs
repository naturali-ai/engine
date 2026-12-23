import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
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
 * A firing whose row commits without its queue item is run by nobody, so one
 * function writes both, and every source of firings goes through it.
 */
test('only triggerFirings.ts writes a firing, with its queue item', () => {
  assert.deepEqual(
    filesMatching(/\bTriggerFiring\s*\.(?:bulkCreate|create|build)\(/),
    ['lib/triggerFirings.ts']
  );
});

/** The start is a queue item's: run outside one, a crash loses the firing. */
test('only the queue worker starts a firing', () => {
  assert.deepEqual(filesMatching(/\brunFiring\(/), [
    'lib/triggerFiringWorker.ts',
  ]);
  assert.deepEqual(filesMatching(/\bdispatchToTarget\(/), [
    'lib/triggerDispatch.ts',
  ]);
});
