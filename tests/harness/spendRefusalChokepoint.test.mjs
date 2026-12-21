import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const code = (file) => {
  return stripComments(fs.readFileSync(file, 'utf-8'));
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  });

const filesMatching = (pattern) => {
  return sourceFiles
    .filter((entry) => {
      return pattern.test(code(path.join(srcDir, entry)));
    })
    .sort();
};

/**
 * A spend binding refuses only what it charges: the charge and the refusal
 * read one predicate of the binding's `charges`, and a model call is asked
 * where its model is built, once its providers are known.
 */
describe('spend refusal chokepoint', () => {
  test('only spendBindingCharges.ts reads what a binding charges, besides its own module', () => {
    assert.deepEqual(
      filesMatching(/\.charges(ProviderSystemTags|Embeddings)\b/),
      ['lib/spendBindingCharges.ts', 'lib/spendBindings.ts']
    );
  });

  test('a model call asks the binding only where its model is built', () => {
    assert.deepEqual(filesMatching(/kind:\s*'model'/), [
      'lib/modelPricingGate.ts',
      'lib/spendBindingCharges.ts',
    ]);
  });

  test('assertSpendPayable is called only by the model build and the agentless gate', () => {
    assert.deepEqual(filesMatching(/\bassertSpendPayable\(/), [
      'lib/modelPricingGate.ts',
      'lib/quotaGates.ts',
    ]);
  });

  test("an actor's new spend is asked once, where a new turn is admitted", () => {
    assert.deepEqual(filesMatching(/\bassertGenerationSpendPayable\(/), [
      'lib/agentGeneration.ts',
    ]);
    assert.deepEqual(filesMatching(/\bassertActorSpendPayable\(/), [
      'lib/actorSpendBindingCharges.ts',
    ]);
  });
});
