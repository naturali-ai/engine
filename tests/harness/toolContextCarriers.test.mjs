import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const modelsDir = path.join(repoRoot, 'packages/postgresdb/src/models');
const libDir = path.join(repoRoot, 'packages/server/src/lib');

/** Source with comments dropped, so prose naming the field is not a hit. */
const code = (file) => {
  return stripComments(fs.readFileSync(file, 'utf-8'));
};

/**
 * A `tool_context` bag is a credential wherever it is stored, so every model
 * that holds one owes the same three answers: the keys are validated and the
 * reserved identity keys stripped before the row is written, the bag is never
 * returned on a read, and whether a `{{secret:...}}` inside it is resolved at
 * use is stated rather than inherited.
 *
 * `toolContextCarrier.ts` is where the first and third are answered once. These
 * hold the set of carriers to the ones that go through it: a sixth model
 * growing the column is the case that would otherwise re-derive the answers by
 * hand, which is how the five here came to disagree.
 */
describe('tool_context carriers', () => {
  /** Model file → the modules that write its bag. */
  const CARRIERS = {
    'EvalRun.ts': ['evaluationRuns.ts'],
    'OrchestrationRun.ts': ['orchestrationEngine.ts'],
    'Session.ts': ['sessionCreate.ts', 'sessions.ts'],
    'Task.ts': ['tasks.ts'],
    'Trigger.ts': ['triggers.ts'],
  };

  const modelsWithBag = fs
    .readdirSync(modelsDir)
    .filter((entry) => {
      return (
        entry.endsWith('.ts') &&
        /declare toolContext:/.test(
          fs.readFileSync(path.join(modelsDir, entry), 'utf-8')
        )
      );
    })
    .sort();

  test('every model carrying a bag is a declared carrier', () => {
    assert.deepEqual(modelsWithBag, Object.keys(CARRIERS).sort());
  });

  test('every carrier takes its bag through the one ingress', () => {
    const missing = Object.values(CARRIERS)
      .flat()
      .filter((module) => {
        return !/acceptStoredToolContext/.test(
          fs.readFileSync(path.join(libDir, module), 'utf-8')
        );
      });

    assert.deepEqual(missing, []);
  });

  /**
   * The one module that builds `tool_context` into an outbound body: the
   * arguments of a nested `naturali-engine` tool call, which is a write the caller's bag
   * is forwarded on, not a read of a stored one.
   */
  const FORWARDS_THE_BAG = ['agentToolResolverNaturaliEngineBody.ts'];

  /**
   * A stored `WorkAuthority` holds an IAM token's layer under the same name;
   * the authority column is never returned on a read.
   */
  const STORES_THE_LAYER = ['workAuthority.ts'];

  /**
   * A queued turn holds its bag encrypted in the item's payload, which no read
   * returns, until the turn runs or fails.
   */
  const SEALS_THE_BAG = ['queuedSecrets.ts'];

  test('a queued turn takes its bag through the ingress, encrypted', () => {
    for (const entry of SEALS_THE_BAG) {
      const source = code(path.join(libDir, entry));
      assert.match(source, /acceptQueuedToolContext\(/);
      assert.match(source, /\btool_context:\s*encryptValue\(/);
      assert.equal(source.match(/\btool_context\s*:/g).length, 2);
    }
  });

  /**
   * The read side, held from the other direction: a bag reaches a response only
   * through a mapper, and a mapper is the one place in `lib` that spells the
   * field in its wire casing. So the field's wire spelling appearing as a key
   * anywhere else in `lib` is a second read path being built.
   */
  test('no module emits the bag on a read', () => {
    const emitting = fs
      .readdirSync(libDir, { recursive: true })
      .filter((entry) => {
        return (
          typeof entry === 'string' &&
          entry.endsWith('.ts') &&
          !FORWARDS_THE_BAG.includes(path.basename(entry)) &&
          !STORES_THE_LAYER.includes(path.basename(entry)) &&
          !SEALS_THE_BAG.includes(path.basename(entry))
        );
      })
      .filter((entry) => {
        return /\btool_context\s*:/.test(code(path.join(libDir, entry)));
      })
      .sort();

    assert.deepEqual(emitting, []);
  });
});

/** The object literals `source` gives as an item's `payload`. */
const payloadLiterals = (source) => {
  return [...source.matchAll(/\bpayload: \{/g)].map((match) => {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    for (let at = open; at < source.length; at += 1) {
      if (source[at] === '{') depth += 1;
      if (source[at] === '}') depth -= 1;
      if (depth === 0) return source.slice(open, at + 1);
    }
    return source.slice(open);
  });
};

/** Whether a payload holds a serialized authority outside `sealValue`. */
const holdsPlainAuthority = (source) => {
  return payloadLiterals(source).some((literal) => {
    return literal
      .replace(/sealValue\(\s*await storedAuthority\(/g, '')
      .includes('storedAuthority(');
  });
};

/**
 * A serialized authority holds an IAM token's layer, so a module that queues
 * work puts one in an item only through `sealValue`.
 */
describe('queued authorities', () => {
  test('an authority enters a queued item only sealed', () => {
    const sources = fs.readdirSync(libDir).filter((entry) => {
      return entry.endsWith('.ts');
    });
    assert.deepEqual(
      sources.filter((entry) => {
        return holdsPlainAuthority(code(path.join(libDir, entry)));
      }),
      []
    );
  });

  test('the check finds one, however deep it sits', () => {
    const item = (authority) => {
      return `enqueue({ payload: { input: { a: 1, authority: ${authority} } } })`;
    };
    const stored = 'await storedAuthority({ projectId: 1 })';
    assert.equal(holdsPlainAuthority(item(stored)), true);
    assert.equal(holdsPlainAuthority(item(`sealValue(${stored})`)), false);
    assert.equal(
      holdsPlainAuthority(`create({ authority: ${stored} })`),
      false
    );
  });
});
