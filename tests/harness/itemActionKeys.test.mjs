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
    .filter((entry) => {
      return (
        entry.endsWith('.ts') &&
        pattern.test(
          stripComments(fs.readFileSync(path.join(srcDir, entry), 'utf-8'))
        )
      );
    })
    .map((entry) => {
      return entry.split(path.sep).join('/');
    })
    .sort();
};

/**
 * The action keys an item's own name decides come from one table, read by
 * every check that names an item: its route, a built-in formation resource, a
 * carried action and `iam/check`. A site spelling the key itself, or spreading
 * a supplied context after it, drifts from the others.
 */
describe('item action keys', () => {
  test("only lib/itemActionKeys.ts names 'ledgers:AccountKey'", () => {
    assert.deepEqual(filesMatching(/['"`]ledgers:AccountKey['"`]/), [
      'lib/itemActionKeys.ts',
    ]);
  });

  test('only itemCheckContext reads the table, so its keys come last', () => {
    assert.deepEqual(filesMatching(/\bitemActionKeys\(/), [
      'lib/itemActionKeys.ts',
    ]);
  });

  test('each check on an item takes its context from itemCheckContext', () => {
    assert.deepEqual(filesMatching(/\bitemCheckContext\(/), [
      'lib/formation-modules/formationCreateTarget.ts',
      'lib/iamCheck.ts',
      'lib/writerRule.ts',
      'rest/v1/formations.ts',
      'rest/v1/resourceAccess.ts',
    ]);
  });
});
