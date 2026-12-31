import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const srcDir = fileURLToPath(
  new URL('../../packages/server/src', import.meta.url)
);

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

const srcFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .sort();

const filesWith = (pattern) => {
  return srcFiles.filter((file) => {
    return pattern.test(code(file));
  });
};

/** The body of `export const <name> =` up to its closing `};`. */
const definition = (file, name) => {
  const source = code(file);
  const start = source.indexOf(`export const ${name} = `);
  assert.notEqual(start, -1, `${name} is not defined in ${file}`);
  return source.slice(start, source.indexOf('\n};', start));
};

/**
 * Files that call `callerToolContext`, each with why its bag is a caller's:
 * its identity keys are stripped by the generation, never read.
 */
const CALLER_BAGS = {
  'lib/channelOneshot.ts': "a channel kind's bag for the turn",
  'lib/sessionOperations.ts': "a session's bag, which a request overrides",
  'rest/v1/helpers.ts': "a request body's bag (`parseToolContextBody`)",
};

/** Files that claim a bag is server-pinned, each with why it is. */
const PINNERS = {
  'lib/toolContext.ts':
    'strips the identity keys, then stamps the trusted ones',
  'lib/toolContextCarrier.ts':
    'every stored or queued bag entered through `acceptQueuedToolContext`',
};

/**
 * A generation started from stored work runs for the actor its pinned bag
 * serves (`withServedActor`), so no call site passes that actor itself. The
 * bag `createGeneration` takes is typed pinned or caller, so a stored bag
 * reaches it only through a reader that pins it or a declared caller ingress.
 */
describe('the tool_context a generation starts with', () => {
  test('createGeneration takes a pinned or a caller bag, never a plain one', () => {
    assert.match(
      code('lib/agentGenerationArgs.ts'),
      /^ {2}toolContext\?: GenerationToolContext;$/m
    );
    assert.match(
      code('lib/toolContext.ts'),
      /export type GenerationToolContext = PinnedToolContext \| CallerToolContext;/
    );
  });

  test('withServedActor reads the actor of a pinned bag only', () => {
    const body = definition('lib/generationAttribution.ts', 'withServedActor');
    assert.match(body, /\bpinnedActorId\(args\.toolContext\)/);
    assert.doesNotMatch(body, /\.actor_id\b|\bservedActorId\(/);
    assert.match(
      definition('lib/toolContext.ts', 'pinnedActorId'),
      /\bisPinnedToolContext\(toolContext\)/
    );
  });

  test('no createGeneration site passes the actor its bag serves', () => {
    const offenders = filesWith(
      /\b(createGeneration|createIdempotentGeneration|startGeneration)\(\{[^;]*\bactorId: servedActorId\(/
    );
    assert.deepEqual(offenders, []);
  });

  test('a nested run serves the actor of the pinned bag it starts with', () => {
    const source = code('lib/orchestrationNestedRun.ts');
    const starterType = source.slice(
      source.indexOf('export type NestedRunStarter = '),
      source.indexOf('\n}) => ')
    );
    assert.match(
      starterType,
      /^ {2}toolContext: PinnedToolContext \| undefined;$/m
    );
    assert.doesNotMatch(starterType, /^ {2}actorId\b/m);
    assert.match(
      source.slice(source.indexOf('export const startNestedRun: ')),
      /\bactorId: pinnedActorId\(toolContext\)/
    );
  });

  test('no nested-run site passes an actor by hand', () => {
    assert.deepEqual(filesWith(/\bstartNestedRun\(\{[^;]*\bactorId\b/), []);
    assert.doesNotMatch(
      code('lib/orchestrationNestedNodes.ts'),
      /\bservedActorId\(/
    );
  });

  test('only a declared caller ingress mints a caller bag', () => {
    const minters = filesWith(/\bcallerToolContext\(/).filter((file) => {
      return file !== 'lib/toolContext.ts';
    });
    assert.deepEqual(minters, Object.keys(CALLER_BAGS).sort());
  });

  test('only the bag modules mint a pinned bag', () => {
    assert.deepEqual(
      filesWith(/\basPinnedToolContext\(|\bas (Pinned|Caller)ToolContext\b/),
      Object.keys(PINNERS).sort()
    );
  });
});
