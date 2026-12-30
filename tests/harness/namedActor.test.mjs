import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { actorTakingOperations } from './actorNamingOperations.mjs';
import { stripComments } from './sourceText.mjs';

const srcDir = fileURLToPath(
  new URL('../../packages/server/src', import.meta.url)
);

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

/**
 * Operations that run work for the `actor_id` their body names, and the check
 * each names it through (`lib/generationAttribution.ts`).
 */
const RUNS_WORK = {
  'POST /documents/:document_id/ingest': 'assertCallerEndUser',
  'POST /documents/ingest': 'assertCallerEndUser',
  'POST /orchestration-runs': 'requireCallerActor',
  'POST /sessions/:session_id/messages': 'requireCallerActor',
  'POST /tools/:tool_id/call': 'requireCallerActor',
};

/** Operations storing what the `actor_id` their body names is said to write. */
const NAMES_AUTHOR = {
  'POST /conversations/:conversation_id/messages':
    'rest/v1/conversationSubResources.ts',
};

/** Operations whose `actor_id` runs nothing: it owns, narrows or signs in. */
const RUNS_NOTHING = [
  'PATCH /addresses/:address_id',
  'POST /actor-tokens',
  'POST /addresses',
  'POST /conversations',
  'POST /knowledge/search',
  'POST /memories',
  'POST /oauth-connections',
  'POST /playbooks/:playbook_id/cases',
  'POST /quotas/units',
  'PUT /quotas/units/holdings',
  'POST /sessions',
  'POST /subscriptions/events',
];

/** The body of `export const <name> =` up to its closing `};`. */
const definition = (file, name) => {
  const source = code(file);
  const start = source.indexOf(`export const ${name} = `);
  assert.notEqual(start, -1, `${name} is not defined in ${file}`);
  return source.slice(start, source.indexOf('\n};', start));
};

/**
 * Work runs for the actor its authority serves: every entry point taking an
 * `actor_id` to run work for checks it against that authority.
 */
describe('the actor work is named for', () => {
  test('every operation taking an actor_id says what it names it for', () => {
    assert.deepEqual(
      actorTakingOperations(),
      [
        ...Object.keys(RUNS_WORK),
        ...Object.keys(NAMES_AUTHOR),
        ...RUNS_NOTHING,
      ].sort()
    );
  });

  test('each check of a named actor holds it to the actor served', () => {
    for (const name of new Set(Object.values(RUNS_WORK))) {
      assert.match(
        definition('lib/generationAttribution.ts', name),
        /\bassertNamesServedActor\(/
      );
    }
    assert.match(
      code('lib/generationAttribution.ts'),
      /const requireCallerSession = [\s\S]*?\bmayRunForActor\(/
    );
  });

  test('each author named is held to the actor served', () => {
    for (const [operation, file] of Object.entries(NAMES_AUTHOR)) {
      const [method, route] = operation.split(' ');
      const source = code(file);
      const start = source.search(
        new RegExp(`\\.${method.toLowerCase()}\\(\\s*'${route}'`)
      );
      assert.notEqual(start, -1, `${operation} is not in ${file}`);
      assert.match(
        source.slice(start, source.indexOf('\n);', start)),
        /\bassertNamesServedActor\(/,
        operation
      );
    }
  });

  test('each entry point names its actor through a check', () => {
    for (const [file, check] of [
      ['lib/documentIngestion.ts', 'assertCallerEndUser'],
      ['lib/orchestrationEngine.ts', 'pinCallerActorToolContext'],
      ['lib/orchestrationNestedNodes.ts', 'requireCallerActor'],
      ['lib/sessionOperations.ts', 'requireCallerActor'],
      ['rest/v1/tools.ts', 'pinCallerActorToolContext'],
    ]) {
      assert.match(code(file), new RegExp(`\\b${check}\\(`), file);
    }
    assert.match(
      definition('lib/generationAttribution.ts', 'pinCallerActorToolContext'),
      /\brequireCallerActor\(/
    );
  });
});
