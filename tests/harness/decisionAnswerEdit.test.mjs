import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  });

const filesMatching = (pattern) => {
  return sourceFiles
    .filter((entry) => {
      return pattern.test(code(entry));
    })
    .sort();
};

/**
 * An approval's edited `arguments` are checked once, by `checkAnswerEdits`,
 * whoever answered: a decision's answers are written only by the two writers
 * in `lib/decisionWrites.ts`, and each takes the `CheckedAnswers` it mints.
 */
describe('decision answer edits are checked at one chokepoint', () => {
  test('only the chokepoint mints checked answers', () => {
    assert.deepEqual(filesMatching(/\bas CheckedAnswers\b/), [
      'lib/approvalEdit.ts',
    ]);
  });

  test('both answer writers take checked answers', () => {
    const record = code('lib/decisionWrites.ts');
    assert.match(record, /answers: CheckedAnswers;/);
    assert.match(record, /DecisionOutcome<CheckedAnswers>/);
  });

  test('no other module writes a decision answer', () => {
    assert.deepEqual(
      filesMatching(
        /\b(Decision\.(update|create)|writeStatus)\(\s*\{(\s*values: \{)?[^}]*\banswers\b/
      ),
      ['lib/decisionWrites.ts']
    );
    assert.doesNotMatch(
      code('lib/decisionWrites.ts'),
      /export const writeStatus\b/
    );
  });

  test('the chokepoint reaches the native registry only lazily', () => {
    assert.doesNotMatch(
      code('lib/approvalEdit.ts'),
      /^import[^;]*from '\.\/agentToolApprovalContinuation';/m
    );
  });

  test('every answer path crosses the chokepoint', () => {
    assert.deepEqual(filesMatching(/\bcheckAnswerEdits\(/), [
      'lib/decisionAnswer.ts',
      'lib/decisionEvaluation.ts',
    ]);
  });
});
