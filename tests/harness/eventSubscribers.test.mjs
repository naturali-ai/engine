import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const srcDir = fileURLToPath(
  new URL('../../packages/server/src/', import.meta.url)
);

const sources = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .map((entry) => {
    return {
      file: entry.split(path.sep).join('/'),
      text: stripComments(fs.readFileSync(path.join(srcDir, entry), 'utf-8')),
    };
  });

const textOf = (name) => {
  return sources.find(({ file }) => {
    return file === name;
  }).text;
};

const filesMatching = (args) => {
  return args.sources
    .filter(({ text }) => {
      return args.pattern.test(text);
    })
    .map(({ file }) => {
      return file;
    })
    .sort();
};

const BUS = 'lib/eventBus.ts';
const OUTBOX = 'lib/eventOutbox.ts';

/** A listener on the in-memory bus, which hears nothing a stopped process emitted. */
const FOLLOWS = /(?<!\.)\bonEvent\(|\beventBus\.\w+\(/;

/**
 * The followers of the in-memory bus, and why each loses nothing that matters
 * when its process stops. Any other subscriber acts on what it hears, so it is
 * durable: an entry of `SUBSCRIBERS` in `lib/eventOutbox.ts`.
 */
const FOLLOWERS = {
  'lib/activity.ts': 'the live feed: a line of it starts no work',
  'lib/playbookExecutions.ts':
    'a shortcut: the queue item of a parked execution rereads its run, which settles it when the run ended unheard',
};

/** An emit with no write to commit with, and why. */
const EMITS_ALONE = {
  'lib/exceptionAutoFile.ts':
    'a tripped guardrail and a spent chain refuse work: nothing is written',
  'lib/spendBindingCharges.ts': 'a refusal of spend, which writes nothing',
  'lib/taskDependencyMoments.ts':
    'a refused `fire_on` move, which writes nothing',
  'lib/tasksAutomationRouting.ts':
    'an outcome no rule matched leaves the task as its completion wrote it',
};

const EMITS = /\b(?:emit|build)\w*Events?\b/;
const NO_TRANSACTION = /\btransaction:\s*null\b/;

const emitsAlone = (list) => {
  return filesMatching({ sources: list, pattern: NO_TRANSACTION }).filter(
    (name) => {
      return EMITS.test(
        list.find(({ file }) => {
          return file === name;
        }).text
      );
    }
  );
};

/** A statement that starts an emit and waits for nothing. */
const UNAWAITED =
  /^[ \t]*(?:void[ \t]+)?(?:emit\w*Events?|storeDecisionEvent|storeEvents)\(/m;

const subscriberNames = () => {
  const [, table] = /const SUBSCRIBERS = \{([\s\S]*?)\n\} as const/.exec(
    textOf(OUTBOX)
  );
  return [...table.matchAll(/^ {2}(\w+): \{/gm)].map((match) => {
    return match[1];
  });
};

describe('event subscribers', () => {
  test('only the live followers listen to the in-memory bus', () => {
    assert.deepEqual(
      filesMatching({ sources, pattern: FOLLOWS }).filter((file) => {
        return file !== BUS;
      }),
      Object.keys(FOLLOWERS)
    );
  });

  test('every durable subscriber has one handler, loaded by lib/queues.ts', () => {
    const handled = sources
      .filter(({ file }) => {
        return file !== OUTBOX;
      })
      .flatMap(({ file, text }) => {
        return [
          ...text.matchAll(/\bhandleEvents\(\{\s*subscriber: '(\w+)'/g),
        ].map((match) => {
          return { file, subscriber: match[1] };
        });
      });
    assert.deepEqual(
      handled
        .map(({ subscriber }) => {
          return subscriber;
        })
        .sort(),
      subscriberNames().sort()
    );
    const queues = textOf('lib/queues.ts');
    for (const { file } of handled) {
      assert.ok(queues.includes(`'./${path.basename(file, '.ts')}'`), file);
    }
  });

  test('an event is stored only through the bus, and run only by the outbox', () => {
    assert.deepEqual(
      filesMatching({
        sources,
        pattern: /\b(?:storeEvents|dispatchStoredEvents)\(/,
      }),
      [BUS]
    );
  });

  test('every emit outside a transaction is listed with its reason', () => {
    assert.deepEqual(emitsAlone(sources), Object.keys(EMITS_ALONE));
  });

  test('an emit is awaited: its transaction commits with it', () => {
    // The tripwire's emit writes with nothing, in a synchronous gate.
    const text = (source) => {
      return source.text.replaceAll('void emitGuardrailTripwireEvent(', '');
    };
    assert.deepEqual(
      filesMatching({
        sources: sources.map((source) => {
          return { file: source.file, text: text(source) };
        }),
        pattern: UNAWAITED,
      }),
      []
    );
  });
});

describe('the checks on fixtures', () => {
  test('a listener, a lone emit and an unawaited emit are found', () => {
    const fixtures = [
      { file: 'a.ts', text: 'onEvent({ handler });' },
      { file: 'b.ts', text: "eventBus.on('naturali-engine:event', run);" },
      { file: 'c.ts', text: 'await emitTaskEvent({ transaction: null });' },
      { file: 'd.ts', text: 'write({ transaction: null });' },
      { file: 'e.ts', text: '  void emitTaskEvent({ transaction });' },
      { file: 'f.ts', text: 'await session.onEvent(inbound);' },
    ];
    assert.deepEqual(filesMatching({ sources: fixtures, pattern: FOLLOWS }), [
      'a.ts',
      'b.ts',
    ]);
    assert.deepEqual(emitsAlone(fixtures), ['c.ts']);
    assert.deepEqual(filesMatching({ sources: fixtures, pattern: UNAWAITED }), [
      'e.ts',
    ]);
  });
});
