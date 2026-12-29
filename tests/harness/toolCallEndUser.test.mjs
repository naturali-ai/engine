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

const occurrences = (source, pattern) => {
  return [...source.matchAll(pattern)].length;
};

/**
 * A tool call spends as the end user it serves because one function answers
 * both: `serveToolCall`, crossed by every `callTool`. A dispatch that reaches
 * the tool around it, or a bag built without the attribution, fails here.
 */
describe('tool call end user chokepoint', () => {
  const dispatch = code('lib/toolsCall.ts');

  test('every tool call is served through callResolvedTool', () => {
    assert.match(
      dispatch,
      /export const callResolvedTool = [\s\S]*const served = await serveToolCall\(\{[\s\S]*return runResolvedTool\(\{ \.\.\.args, \.\.\.served \}\);/
    );
    assert.deepEqual(filesMatching(/\bserveToolCall\(/), ['lib/toolsCall.ts']);
  });

  test('the dispatch past it is reached there and by a pipeline step only', () => {
    assert.doesNotMatch(dispatch, /export const runResolvedTool\b/);
    // Its declaration, a pipeline's inline step, and callResolvedTool.
    assert.equal(occurrences(dispatch, /\brunResolvedTool\b/g), 3);
  });

  test('a bag names its served actor only beside the attribution', () => {
    assert.deepEqual(filesMatching(/\bexport const toolCallContext\b/), []);
    assert.deepEqual(filesMatching(/\bwithServedEndUser\(/), [
      'lib/toolCallContext.ts',
      'lib/toolCallEndUser.ts',
    ]);
  });

  test('a call that is new work is admitted for its end user first', () => {
    const start = code('lib/tools.ts').split(
      'export const startToolCall = '
    )[1];
    const admitted = start.indexOf('assertSubjectAdmitted({ subject })');
    const called = start.indexOf('return callTool(args)');
    assert.ok(admitted !== -1 && admitted < called);
    assert.match(start, /\bresolveToolCallSubject\(args\)/);
  });
});
