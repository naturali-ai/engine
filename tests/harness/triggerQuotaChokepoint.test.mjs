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

const filesMatching = (pattern) => {
  return sourceFiles
    .filter((entry) => {
      return pattern.test(code(entry));
    })
    .sort();
};

/**
 * A trigger record is inserted at one place, inside the `triggers` quota
 * gate, so REST, formations and `builtin` tools all answer to the cap.
 */
describe('triggers quota chokepoint', () => {
  test('a trigger row is inserted only in lib/triggers.ts', () => {
    assert.deepEqual(
      filesMatching(/\bTrigger\.(create|bulkCreate|upsert|findOrCreate)\(/),
      ['lib/triggers.ts']
    );
    const inserts =
      code('lib/triggers.ts').match(
        /\bTrigger\.(create|bulkCreate|upsert|findOrCreate)\(/g
      ) ?? [];
    assert.equal(inserts.length, 1, 'one insert');
  });

  test('the insert runs inside insertWithinTriggerQuotas', () => {
    const source = code('lib/triggers.ts');
    const gateAt = source.indexOf('insertWithinTriggerQuotas({');
    const insertAt = source.indexOf('db.Trigger.create(');
    assert.notEqual(gateAt, -1, 'calls insertWithinTriggerQuotas');
    const insertKey = source.indexOf('insert:', gateAt);
    assert.ok(
      insertKey !== -1 && insertKey < insertAt,
      'the insert is the gate callback'
    );
    assert.match(
      source.slice(insertAt, source.indexOf(';', insertAt)),
      /\{\s*transaction\s*\}/,
      'the insert joins the gate transaction'
    );
  });
});
