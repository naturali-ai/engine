import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const sources = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .sort()
  .map((file) => {
    return {
      file,
      source: stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8')),
    };
  });

const filesMatching = (pattern) => {
  return sources
    .filter(({ source }) => {
      return pattern.test(source);
    })
    .map(({ file }) => {
      return file;
    });
};

/**
 * What a subscriber is under has one reader and a subscription one writer: a
 * second could serve a state the gateway has moved on from.
 */
describe('subscription chokepoint', () => {
  test('one module reads the terms, for the cap and for the quotas', () => {
    assert.deepEqual(filesMatching(/\bsubscriptionTermsOf\b/), [
      'lib/subscriptionQuotas.ts',
      'lib/subscriptionState.ts',
      'middleware/authTerms.ts',
    ]);
    assert.deepEqual(filesMatching(/\bPLAN_STATE_COLUMNS\b/), [
      'lib/planColumns.ts',
      'lib/plans.ts',
      'lib/subscriptionState.ts',
    ]);
  });

  test('only an event writes a subscription', () => {
    assert.deepEqual(
      filesMatching(
        /\bdb\.Subscription\.(create|bulkCreate|upsert|update|findOrCreate)\b|\bdb\.SubscriptionEvent\b/
      ),
      ['lib/subscriptionEvents.ts']
    );
  });

  test("every spend and units check reads the plan's quotas", () => {
    assert.deepEqual(filesMatching(/\bsubscriptionQuotasOf\(/), [
      'lib/quotaEnforcement.ts',
      'lib/quotaUnits.ts',
    ]);
  });
});
