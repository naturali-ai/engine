import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  SERVED_ACTOR_EXTENSION,
  specOperations,
} from './servedActorOperations.mjs';

const VALUES = ['own', 'refused', 'shared'];

/**
 * Every operation states how it confines a request serving an actor: `own`
 * reaches that actor's items only, `shared` answers what the project holds for
 * no person, `refused` is closed to it. `middleware/servedActor.ts` refuses an
 * operation that states nothing.
 */
describe('served actor declaration', () => {
  test('every operation states how it confines a served actor', () => {
    const operations = specOperations();
    assert.ok(operations.length > 0);
    const undeclared = operations
      .filter(({ operation }) => {
        return !VALUES.includes(operation[SERVED_ACTOR_EXTENSION]);
      })
      .map(({ operation }) => {
        return `${operation.operationId}: ${operation[SERVED_ACTOR_EXTENSION]}`;
      });
    assert.deepEqual(undeclared, []);
  });
});
