// The arguments both model backends give a forced call: the stub and the
// `tool_choice` shim in front of Ollama build them with one function.
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildToolArguments } from '../mocks/toolCalls.mjs';

const parameters = {
  type: 'object',
  properties: {
    content: { type: 'string' },
    path: { type: 'string' },
  },
};

test('an optional argument the prompt spells out is filled whole', () => {
  assert.deepEqual(
    buildToolArguments({
      parameters,
      text: 'Update the note with the content: Updated by the agent.',
    }),
    { content: 'Updated by the agent.' }
  );
});

test('an optional argument the prompt does not name is left out', () => {
  assert.deepEqual(
    buildToolArguments({ parameters, text: 'Update the note.' }),
    {}
  );
});

test('a required string the prompt does not name is the whole prompt', () => {
  const text = 'Alice moved to the West Coast.';
  assert.deepEqual(
    buildToolArguments({
      parameters: { ...parameters, required: ['content'] },
      text,
    }),
    { content: text }
  );
});
