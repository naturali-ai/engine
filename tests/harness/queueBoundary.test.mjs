import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

/** The internal queue: the only code that claims work or touches its table. */
const MODULE = 'lib/queue/';

const sources = () => {
  return fs
    .readdirSync(srcDir, { recursive: true })
    .filter((entry) => {
      return entry.endsWith('.ts');
    })
    .map((entry) => {
      const file = entry.split(path.sep).join('/');
      const text = fs.readFileSync(path.join(srcDir, entry), 'utf-8');
      return { file, text: stripComments(text) };
    });
};

const inside = ({ file }) => {
  return file.startsWith(MODULE);
};

const filesMatching = (args) => {
  return args.sources
    .filter(({ text }) => {
      return args.pattern.test(text);
    })
    .map(({ file }) => {
      return file;
    });
};

const CLAIM = /\bSKIP\s+LOCKED\b/i;
const TABLE = /\bqueue_items\b|\bdb\.QueueItem\b|\bmodels\.QueueItem\b/;

/**
 * What the module may import, beside its own files: the database and process
 * plumbing no feature owns. A due condition or a cap of a feature is SQL its
 * module passes in, so the queue can be extracted as it stands.
 */
const ALLOWED_IMPORTS = [
  '../../db',
  '../advisoryLocks',
  '../callerSignal',
  '../dbTransaction',
  '../leases',
  '../loggableError',
  '../requestCorrelation',
  '../scheduler',
  '../storedError',
  '@naturali/engine-postgresdb',
  '@ttoss/postgresdb',
  'debug',
  'node:crypto',
];

/** The features the queue serves, by the words their code is made of. */
const FEATURES =
  /orchestration|\beval|evaluation|project|channel|conversation|playbook|\bagent/i;

const foreignImports = (text) => {
  return [...text.matchAll(/\bfrom\s+'([^']+)'/g)]
    .map((match) => {
      return match[1];
    })
    .filter((specifier) => {
      return (
        !specifier.startsWith('./') && !ALLOWED_IMPORTS.includes(specifier)
      );
    });
};

const foreignModels = (text) => {
  return [...text.matchAll(/\bdb\.(\w+)/g)]
    .map((match) => {
      return match[1];
    })
    .filter((name) => {
      return name !== 'QueueItem' && name !== 'sequelize';
    });
};

describe('internal queue', () => {
  const all = sources();
  const own = all.filter(inside);
  const others = all.filter((source) => {
    return !inside(source);
  });

  test('no other module claims work with SKIP LOCKED: it registers a queue', () => {
    assert.deepEqual(filesMatching({ sources: others, pattern: CLAIM }), []);
    assert.deepEqual(filesMatching({ sources: own, pattern: CLAIM }), [
      `${MODULE}claim.ts`,
    ]);
  });

  test('no other module reads or writes the queue table', () => {
    assert.deepEqual(filesMatching({ sources: others, pattern: TABLE }), []);
  });

  test('other modules use it through its index', () => {
    assert.deepEqual(
      filesMatching({
        sources: others,
        pattern: /from\s+'[^']*\/queue\/[^']+'/,
      }),
      []
    );
  });

  test('it imports no feature', () => {
    const foreign = own.flatMap(({ text }) => {
      return [...foreignImports(text), ...foreignModels(text)];
    });
    assert.deepEqual(foreign, []);
  });

  test('it names no feature', () => {
    assert.deepEqual(filesMatching({ sources: own, pattern: FEATURES }), []);
  });

  test('every module registering a queue is imported by lib/queues.ts', () => {
    const imported = [
      ...all
        .find(({ file }) => {
          return file === 'lib/queues.ts';
        })
        .text.matchAll(/^import '\.\/([^']+)';/gm),
    ].map((match) => {
      return `lib/${match[1]}.ts`;
    });
    assert.deepEqual(
      imported.sort(),
      filesMatching({
        sources: others,
        // `eventOutbox.ts` registers a queue per call to its `handleEvents`.
        pattern: /\b(?:registerQueue|handleEvents)\(/,
      })
        .filter((file) => {
          return file !== 'lib/eventOutbox.ts';
        })
        .sort()
    );
  });
});

describe('the checks on fixtures', () => {
  test('a claim, a table read and a foreign import are found', () => {
    const sources = [
      { file: 'a.ts', text: 'FOR UPDATE\n  SKIP LOCKED' },
      { file: 'b.ts', text: 'db.QueueItem.findAll()' },
    ];
    assert.deepEqual(filesMatching({ sources, pattern: CLAIM }), ['a.ts']);
    assert.deepEqual(filesMatching({ sources, pattern: TABLE }), ['b.ts']);
    assert.deepEqual(foreignImports("import { x } from '../projects';"), [
      '../projects',
    ]);
    assert.deepEqual(foreignModels('db.Project.findOne()'), ['Project']);
  });
});
