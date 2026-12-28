import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

const ROOT = new URL('../..', import.meta.url).pathname;
const SERVER = `${ROOT}packages/server/src/`;

const read = (path) => {
  return readFileSync(`${SERVER}${path}`, 'utf-8');
};

const tsFiles = (dir) => {
  return readdirSync(`${SERVER}${dir}`, { recursive: true })
    .filter((file) => {
      return file.endsWith('.ts');
    })
    .map((file) => {
      return `${dir}${file}`;
    });
};

/**
 * Whether the work answering a decision is the work it holds has one answer,
 * `lib/decisionSelfAnswer.ts`, keyed by every source type; who else answers
 * is the policies' call.
 */
describe('self-answering is decided at one chokepoint', () => {
  test('every source type states whether it holds the answering work', () => {
    const source = read('lib/decisionSelfAnswer.ts');
    assert.match(
      source,
      /const HOLDS_ANSWERING: Record<ApprovalSourceType, HoldsAnswering>/
    );
  });

  test('answering a decision crosses the chokepoint', () => {
    assert.match(
      read('rest/v1/decisionApprovalAccess.ts'),
      /await assertNotSelfAnswer\(/
    );
  });

  test('the answer route and a read of who may answer share one check', () => {
    const naming = tsFiles('rest/v1/').filter((file) => {
      return read(file).includes('deciders:AnswerDecision');
    });
    assert.deepEqual(
      naming.filter((file) => {
        return file !== 'rest/v1/decisionApprovalAccess.ts';
      }),
      ['rest/v1/decisionAccess.ts']
    );
    assert.match(read('rest/v1/deciders.ts'), /\bawait answerCheck\(/);
    assert.match(read('rest/v1/decisionAccess.ts'), /\bisSelfAnswer\(/);
  });

  test('no answer path refuses in-process work on its own', () => {
    const answerPaths = [
      ...tsFiles('rest/v1/').filter((file) => {
        return /decision|decider/i.test(file);
      }),
      ...tsFiles('lib/').filter((file) => {
        return /^lib\/decision/.test(file);
      }),
    ];
    for (const file of answerPaths) {
      assert.doesNotMatch(
        read(file),
        /if \(args\.authUser\.work\)|DECISION_ANSWERED_BY_PERSON/,
        `${file} refuses in-process work itself`
      );
    }
  });
});
