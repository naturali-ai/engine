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

/** The files that read the rows, and what each reads them for. */
const READERS = {
  'lib/actorUnionMoves.ts': 'moves every one of an actor to another',
  'lib/subscriptionEvents.ts': 'the one an event names',
  'lib/subscriptionQuotaEvents.ts': 'the one whose quota was exceeded',
  'lib/subscriptionRenewals.ts': 'those a subscriber is not deleted with',
  'lib/subscriptionState.ts': 'the one that governs',
  'lib/subscriptions.ts': 'the one a route names, and the list',
};

/**
 * What a subscriber is under has one reader and a subscription one writer: a
 * second could serve a state the gateway has moved on from.
 */
describe('subscription chokepoint', () => {
  test('one module reads the terms, for the cap, the quotas and the entitlements', () => {
    assert.deepEqual(filesMatching(/\bsubscriptionTermsOf\b/), [
      'lib/subscriptionEntitlements.ts',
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

  // Any other read of the rows would choose the governing one its own way.
  test('nothing else resolves which subscription governs', () => {
    assert.deepEqual(
      filesMatching(
        /\bdb\.Subscription\b(?!\.(create|count)\b)|\b(FROM|JOIN|UPDATE)\s+"?subscriptions\b|\bmodel: db\.Subscription\b/
      ),
      Object.keys(READERS)
    );
    assert.deepEqual(filesMatching(/\bgraceEndsAt\(/), [
      'lib/subscriptionState.ts',
    ]);
    assert.deepEqual(filesMatching(/\bsubscriberOf\(/), [
      'lib/callSubject.ts',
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
