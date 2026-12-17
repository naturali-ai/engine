import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const filesMatching = (pattern) => {
  return fs
    .readdirSync(srcDir, { recursive: true })
    .filter((entry) => {
      return (
        entry.endsWith('.ts') &&
        pattern.test(
          stripComments(fs.readFileSync(path.join(srcDir, entry), 'utf-8'))
        )
      );
    })
    .sort();
};

/**
 * The transcript shows what a turn injected from its `system.json`, which
 * `composeTurnMessages` records from its `context`. A message built anywhere
 * else would reach the model and never the transcript.
 */
describe('turn context chokepoint', () => {
  test('only composeTurnMessages assembles the prompt a turn sends', () => {
    assert.deepEqual(filesMatching(/\bbuildAllMessages\(/), [
      'lib/turnSystemPrompt.ts',
    ]);
    assert.deepEqual(filesMatching(/\bcomposeTurnMessages\(/), [
      'lib/agentGenerationContext.ts',
    ]);
  });

  test('knowledge is injected only by the context composeTurnMessages records', () => {
    // Both return their messages to `assembleContextMessages`, which passes
    // them as `context`.
    assert.deepEqual(filesMatching(/\bknowledgeMessage\(/), [
      'lib/agentKnowledge.ts',
      'lib/playbookTurnContext.ts',
    ]);
  });
});
