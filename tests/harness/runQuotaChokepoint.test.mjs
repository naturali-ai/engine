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

/** The body of `const <name> = ` up to the next top-level const. */
const bodyOf = (file, name) => {
  const source = code(file);
  const start = source.indexOf(`const ${name} = `);
  assert.notEqual(start, -1, `${file} declares ${name}`);
  const ends = [
    source.indexOf('\nconst ', start + 1),
    source.indexOf('\nexport const ', start + 1),
  ].filter((index) => {
    return index !== -1;
  });
  return source.slice(start, ends.length ? Math.min(...ends) : undefined);
};

const callsBefore = (body, gate, work) => {
  const gateAt = body.indexOf(`${gate}(`);
  const workAt = body.indexOf(work);
  assert.notEqual(gateAt, -1, `calls ${gate}`);
  assert.notEqual(workAt, -1, `reaches ${work}`);
  assert.ok(gateAt < workAt, `${gate} precedes ${work}`);
};

/**
 * A run is a generation, a tool execution or, for a quota that counts them, a
 * direct knowledge search. Each is asked of the `runs`
 * quotas before it starts, at the one place every one of its kind crosses.
 */
describe('runs quota chokepoint', () => {
  test('a tool_execution event is written only in usageToolRecording.ts', () => {
    assert.deepEqual(
      filesMatching(/\binsertUsageEvent\([\s\S]*?TOOL_EXECUTION_METER_TYPE/),
      ['lib/usageToolRecording.ts']
    );
    assert.deepEqual(filesMatching(/\bwriteToolExecutionEvent\b/), [
      'lib/usageToolRecording.ts',
    ]);
  });

  test('every tool execution meter asks the runs quota before it runs', () => {
    const file = 'lib/usageToolRecording.ts';
    callsBefore(
      bodyOf(file, 'meterToolExecution'),
      'assertRunWithinQuota',
      'args.send('
    );
    callsBefore(
      bodyOf(file, 'meterNativeToolExecution'),
      'assertRunWithinQuota',
      'args.run('
    );
    const writers = code(file).match(/\bwriteToolExecutionEvent\(/g) ?? [];
    const persists = code(file).match(/\bpersistToolExecution\(/g) ?? [];
    assert.equal(writers.length, 2, 'called by the two meters only');
    assert.equal(persists.length, 1, 'called by the outbound meter only');
  });

  test('a direct search asks the runs quota before it runs', () => {
    const file = 'lib/usageSearchRecording.ts';
    callsBefore(
      bodyOf(file, 'meterKnowledgeSearch'),
      'assertSearchWithinQuota',
      'args.search('
    );
    assert.deepEqual(
      filesMatching(/\binsertUsageEvent\([\s\S]*?KNOWLEDGE_SEARCH_METER_TYPE/),
      [file]
    );
    assert.deepEqual(
      filesMatching(/\bmeterKnowledgeSearch\(/).filter((entry) => {
        return entry !== file;
      }),
      ['rest/v1/knowledge.ts']
    );
  });

  test('every generation asks the runs quota at its admission', () => {
    callsBefore(
      bodyOf('lib/agentGeneration.ts', 'prepareGeneration'),
      'admitWithinQuota',
      'resolveContextAndRecord('
    );
    assert.match(
      bodyOf('lib/agentGeneration.ts', 'admitWithinQuota'),
      /\bassertSubjectAdmitted\(/
    );
    assert.match(
      bodyOf('lib/quotaGates.ts', 'assertSubjectAdmitted'),
      /\bcheckGenerationQuota\(/
    );
    callsBefore(
      bodyOf('lib/quotaEnforcement.ts', 'evaluateGenerationQuotas'),
      'evaluateRunQuotas',
      'evaluateSpendQuotas('
    );
  });
});
