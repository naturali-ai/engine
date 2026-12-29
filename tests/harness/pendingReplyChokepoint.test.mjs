import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');
const RECOVERY = 'lib/conversationTurnRecovery.ts';

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

const filesMatching = (pattern) => {
  return fs
    .readdirSync(srcDir, { recursive: true })
    .filter((entry) => {
      return entry.endsWith('.ts') && pattern.test(code(entry));
    })
    .sort();
};

/**
 * A recovered turn's reply is stored only while its generation is
 * `reply_pending`, so a reply a person deleted is never stored again.
 */
describe('pending reply chokepoint', () => {
  test('only recoverPendingReply stores a recorded reply', () => {
    assert.deepEqual(filesMatching(/\bstoreRecordedReply\b/), [RECOVERY]);
    assert.doesNotMatch(
      code(RECOVERY),
      /export\s+const\s+storeRecordedReply\b/
    );
    const calls = [...code(RECOVERY).matchAll(/\bstoreRecordedReply\(/g)];
    assert.equal(calls.length, 1);
    const recover = code(RECOVERY).split(
      /\bexport const recoverPendingReply\b/
    )[1];
    assert.match(recover.split(/\nexport const /)[0], /\bstoreRecordedReply\(/);
  });
});
