import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const srcDir = fileURLToPath(
  new URL('../../packages/server/src', import.meta.url)
);

const filesMatching = (pattern) => {
  return fs
    .readdirSync(srcDir, { recursive: true })
    .filter((file) => {
      return (
        file.endsWith('.ts') &&
        pattern.test(
          stripComments(fs.readFileSync(path.join(srcDir, file), 'utf8'))
        )
      );
    })
    .sort();
};

/**
 * What a contact reads of a turn that ended without an answer is decided once,
 * from the failure to its reason to its line (`lib/channelFailure.ts`).
 */
describe('channel failure line chokepoint', () => {
  test('only channelFailure.ts sends the neutral line', () => {
    assert.deepEqual(filesMatching(/\bNEUTRAL_LINE\b/), [
      'lib/channelFailure.ts',
      'lib/channelLines.ts',
    ]);
  });

  test('only channelFailure.ts chooses between the owner’s lines', () => {
    assert.deepEqual(filesMatching(/\b(onErrorText|refusalTexts)\b/), [
      'lib/channelFailure.ts',
      'lib/channels.ts',
    ]);
  });

  test('no other channel module reads what a spend refusal is', () => {
    assert.deepEqual(
      filesMatching(/ACTOR_SPEND_UNPAYABLE/).filter((file) => {
        return file.startsWith('lib/channel');
      }),
      ['lib/channelFailure.ts']
    );
  });
});
