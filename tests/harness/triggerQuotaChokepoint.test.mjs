import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  });

const TRIGGER_WRITE =
  /\bTrigger\.(create|bulkCreate|build|upsert|findOrCreate)\(|INSERT\s+INTO\s+"triggers"/;

/**
 * A `triggers` quota counts and refuses at the one place a trigger record is
 * created, so REST, formations and a `builtin` tool all cross it.
 */
describe('triggers quota chokepoint', () => {
  test('a trigger record is created only in lib/triggers.ts', () => {
    const writers = sourceFiles
      .filter((entry) => {
        return TRIGGER_WRITE.test(code(entry));
      })
      .sort();
    assert.deepEqual(writers, ['lib/triggers.ts']);
  });

  test('that create runs inside createWithinTriggerQuota', () => {
    const source = code('lib/triggers.ts');
    const writes = source.match(new RegExp(TRIGGER_WRITE, 'g')) ?? [];
    assert.equal(writes.length, 1, 'one trigger write');
    const gated = source.match(
      /createWithinTriggerQuota\(\{[\s\S]*?create:\s*\(transaction\)\s*=>\s*\{\s*return db\.Trigger\.create\(/
    );
    assert.ok(gated, 'db.Trigger.create is the quota gate callback');
  });
});
