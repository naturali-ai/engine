import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const SUBJECT_MODULE = 'lib/callSubject.ts';

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .sort();

/** Each admission check and usage charge, by the module that exports it. */
const SUBJECT_READERS = {
  'lib/quotaEnforcement.ts': [
    'evaluateRequestQuotas',
    'evaluateSpendQuotas',
    'evaluateGenerationQuotas',
  ],
  'lib/quotaGates.ts': [
    'checkGenerationQuota',
    'assertProjectSpendWithinQuota',
  ],
  'lib/quotaRuns.ts': ['evaluateRunQuotas', 'assertRunWithinQuota'],
  'lib/actorSpendBindingCharges.ts': [
    'assertActorSpendPayable',
    'chargeActorUsageEvent',
  ],
  'lib/spendBindingCharges.ts': ['assertSpendPayable', 'chargeUsageEvent'],
  'lib/corpusWriteQuotas.ts': ['assertCorpusWriteQuotas'],
  'lib/usageEventWrite.ts': ['insertUsageEvent'],
  'lib/usageTokenEvent.ts': ['persistTokenEvent'],
  'lib/usageRecording.ts': ['recordGenerationUsage', 'recordCompletionUsage'],
  'lib/usageEmbeddingRecording.ts': ['recordEmbeddingUsage'],
  'lib/quotaStorage.ts': ['assertStorageQuota'],
  'lib/quotaRecordCount.ts': ['writeWithinRecordQuotas'],
  'lib/quotaProviderSpend.ts': ['assertProviderSpendWithinQuota'],
  'lib/modelPricingGate.ts': ['buildPricedModels', 'buildPricedModel'],
};

const READER_NAMES = Object.values(SUBJECT_READERS).flat();

/** How a call's actor, its session, its group or its paying account is resolved. */
const ACTOR_RESOLUTION =
  /\b(?:resolveGenerationEndUser|resolveCallEndUser|resolveEndUserAttribution|endUserPayer)\(|\bdb\.(?:Actor|ActorGroup|Session)\.find/;

const CALLS_A_READER = new RegExp(`\\b(?:${READER_NAMES.join('|')})\\(`);

/** The parameter list of `export const <name> = async [<T>](args: { … })`. */
const parametersOf = (file, name) => {
  const source = code(file);
  const start = source.search(
    new RegExp(`export const ${name} = async (?:<\\w+>)?\\(`)
  );
  assert.notEqual(start, -1, `${file} exports async ${name}`);
  const end = source.indexOf('=>', start);
  return source.slice(start, end);
};

/**
 * A call's subject (project, api key, agent, actor) and its paying account are
 * resolved once, in `lib/callSubject.ts`, and every admission check and usage
 * charge reads that one answer.
 */
describe('call subject chokepoint', () => {
  test('every admission check and usage charge takes a required subject', () => {
    for (const [file, names] of Object.entries(SUBJECT_READERS)) {
      for (const name of names) {
        assert.match(
          parametersOf(file, name),
          /\bsubject: CallSubject;/,
          `${file} › ${name} takes \`subject: CallSubject\``
        );
      }
    }
  });

  test("a call's paying account is named only by the subject module", () => {
    const naming = sourceFiles.filter((file) => {
      return /\bendUserPayer\(/.test(code(file));
    });
    assert.deepEqual(naming, [SUBJECT_MODULE]);
  });

  test('every subject is built with the payer its group and actor name', () => {
    const source = code(SUBJECT_MODULE);
    assert.equal(source.match(/\bpayerOf\(/g)?.length, 1);
    assert.doesNotMatch(source, /\bpayer: (?!EndUserPayer|payerOf\()/);
  });

  test('a charge debits and a refusal reads the account of the payer', () => {
    const source = code('lib/actorSpendBindingCharges.ts');
    assert.deepEqual(source.match(/\b(?:from|key): [\w.]+/g), [
      'from: args.payer.accountKey',
      'key: payer.accountKey',
    ]);
  });

  test("a call's group is resolved beside its actor, for its subject and its record", () => {
    const resolving = sourceFiles.filter((file) => {
      return /\bresolveCallEndUser\(/.test(code(file));
    });
    assert.deepEqual(resolving, [
      SUBJECT_MODULE,
      'lib/generationAttribution.ts',
    ]);
  });

  test("a usage event's group is its subject's", () => {
    assert.match(
      code('lib/usageEventWrite.ts'),
      /actorGroupPublicId: subject\.actorGroupPublicId,/
    );
  });

  test("no file that checks or charges a call resolves the call's actor itself", () => {
    const offenders = sourceFiles.filter((file) => {
      if (file === SUBJECT_MODULE) return false;
      const source = code(file);
      return CALLS_A_READER.test(source) && ACTOR_RESOLUTION.test(source);
    });
    assert.deepEqual(offenders, []);
  });

  test("the model build checks spend against its caller's subject", () => {
    assert.doesNotMatch(code('lib/modelPricingGate.ts'), /\bprojectSubject\(/);
  });

  test("a turn's token events read the subject it was admitted with", () => {
    const recording = code('lib/usageRecording.ts');
    const start = recording.indexOf('const writeGenerationEvent = ');
    assert.notEqual(start, -1, 'usageRecording.ts has writeGenerationEvent');
    const paths = {
      'lib/usageTokenEvent.ts': code('lib/usageTokenEvent.ts'),
      'lib/generationLifecycle.ts': code('lib/generationLifecycle.ts'),
      'lib/usageRecording.ts › writeGenerationEvent': recording.slice(
        start,
        recording.indexOf('\n};\n', start)
      ),
    };
    for (const [path, source] of Object.entries(paths)) {
      assert.doesNotMatch(
        source,
        /\bsubjectOfRows\(/,
        `${path} re-derives the subject`
      );
    }
  });

  test("embedding and completion token events read their caller's subject", () => {
    for (const file of [
      'lib/usageEmbeddingRecording.ts',
      'lib/usageRecording.ts',
    ]) {
      assert.doesNotMatch(
        code(file),
        /\bsubjectOfRows\(/,
        `${file} re-derives the subject`
      );
    }
  });

  test('the checks and charges import no actor resolution', () => {
    for (const file of Object.keys(SUBJECT_READERS)) {
      assert.doesNotMatch(
        code(file),
        /from '\.\/generationAttribution'/,
        `${file} imports generationAttribution`
      );
    }
  });
});
