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

  test("an actor's new spend is asked where each charged call is admitted", () => {
    assert.deepEqual(filesMatching(/\bassertActorSpendPayable\(/), [
      'lib/quotaGates.ts',
      'lib/usageToolRecording.ts',
    ]);
    assert.deepEqual(filesMatching(/\bassertSubjectAdmitted\(/), [
      'lib/agentGeneration.ts',
      'lib/tools.ts',
    ]);
  });
});

/** Each code of the registry with its declared status. */
const registryCodes = [
  ...code(path.join(srcDir, 'errors/codes.ts')).matchAll(
    /^ {2}([A-Z][A-Z0-9_]*): \{\s*httpStatus: (\d+)/gm
  ),
].map(([, name, status]) => {
  return { name, status };
});

/** The modules that refuse spend for a payer. */
const SPEND_MODULE =
  /^lib\/(?:actorS|s)pendBinding\w*Charges\.ts$|MonthlyLimit\.ts$/;

/**
 * What a refused step comes to (`lib/stepRefusal.ts`) is one answer for
 * admission and for every payer: the mark is made where the refusal is built,
 * and each kind of work asks that one predicate.
 */
describe('step refusal chokepoint', () => {
  const module = code(path.join(srcDir, 'lib/stepRefusal.ts'));
  const spendCodes = [
    ...module
      .match(/export const SPEND_REFUSAL_CODES = \[([^\]]*)\]/)[1]
      .matchAll(/'(\w+)'/g),
  ].map((match) => {
    return match[1];
  });

  test('every code answered 402 is a spend refusal', () => {
    const payment = registryCodes.filter(({ status }) => {
      return status === '402';
    });
    assert.ok(payment.length > 0);
    for (const { name } of payment) assert.ok(spendCodes.includes(name), name);
  });

  test('only spendRefusal builds a spend refusal', () => {
    const built = new RegExp(
      `new DomainError\\(\\s*['"\`](?:${spendCodes.join('|')})\\b`
    );
    assert.deepEqual(filesMatching(built), []);
  });

  test('a module that charges a payer throws only marked or validation refusals', () => {
    const modules = sourceFiles.filter((entry) => {
      return SPEND_MODULE.test(entry);
    });
    assert.ok(modules.length >= 3);
    for (const entry of modules) {
      const thrown = [
        ...code(path.join(srcDir, entry)).matchAll(
          /new DomainError\(\s*([^,\s]+)/g
        ),
      ].map((match) => {
        return match[1];
      });
      assert.deepEqual(
        thrown.filter((name) => {
          return name !== "'VALIDATION_FAILED'";
        }),
        [],
        entry
      );
    }
  });

  test('a refusal is marked only by its module and by admission', () => {
    assert.deepEqual(filesMatching(/\bmarkStepRefusal\(/), [
      'lib/admission.ts',
      'lib/stepRefusal.ts',
    ]);
    assert.deepEqual(filesMatching(/\bspendRefusal\(/), [
      'lib/actorSpendBindingCharges.ts',
      'lib/spendBindingCharges.ts',
      'lib/spendBindingMonthlyLimit.ts',
    ]);
  });

  test('each kind of work asks isStepRefusal', () => {
    assert.deepEqual(filesMatching(/\bisStepRefusal\(/), [
      'lib/decisionEvaluation.ts',
      'lib/evaluationDeciderScorer.ts',
      'lib/evaluationRunExecution.ts',
      'lib/evaluationWorker.ts',
      'lib/guardrailContext.ts',
      'lib/orchestrationRetry.ts',
      'lib/orchestrationRunLoop.ts',
      'lib/playbookExecutionSettle.ts',
      'lib/tasksAutomation.ts',
    ]);
  });
});
