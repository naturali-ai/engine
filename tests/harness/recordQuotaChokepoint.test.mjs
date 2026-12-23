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

/** Each record a quota counts: the one file that inserts it. */
const COUNTED = [
  { metric: 'triggers', model: 'Trigger', file: 'lib/triggers.ts' },
  {
    metric: 'channels',
    model: 'Channel',
    file: 'lib/channels.ts',
    // The quota counts active channels, and this one writes inactive ones.
    inactive: 'lib/channelImport.ts',
  },
];

/** The text of each `writeWithinRecordQuotas({ … })` call of `source`. */
const gates = (source) => {
  return [...source.matchAll(/writeWithinRecordQuotas\(\{/g)].map(
    ({ index }) => {
      let depth = 0;
      for (let at = source.indexOf('{', index); at < source.length; at += 1) {
        if (source[at] === '{') depth += 1;
        if (source[at] === '}') depth -= 1;
        if (depth === 0) return source.slice(index, at);
      }
      return '';
    }
  );
};

/**
 * A counted record is inserted at one place, inside its quota's gate, so REST,
 * formations and `builtin` tools all answer to the cap.
 */
describe('record quota chokepoint', () => {
  for (const { metric, model, file, inactive } of COUNTED) {
    const insert = new RegExp(
      `\\b${model}\\.(create|bulkCreate|upsert|findOrCreate)\\(`,
      'g'
    );

    test(`${metric}: a row is inserted once, in ${file}`, () => {
      assert.deepEqual(
        filesMatching(new RegExp(insert.source)),
        [file, inactive].filter(Boolean).sort()
      );
      assert.equal((code(file).match(insert) ?? []).length, 1, 'one insert');
    });

    test(`${metric}: the insert runs in the gate, in its transaction`, () => {
      const gate = gates(code(file)).find((text) => {
        return new RegExp(insert.source).test(text);
      });
      assert.ok(gate, 'the insert is inside writeWithinRecordQuotas');
      assert.match(gate, new RegExp(`metric: '${metric}'`));
      assert.match(
        gate.slice(gate.search(new RegExp(insert.source))),
        /\{\s*transaction\s*\}/,
        'the insert joins the gate transaction'
      );
    });
  }

  test('an import writes a channel only inactive, so it adds to no count', () => {
    const source = code('lib/channelImport.ts');
    const writes = [
      ...source.matchAll(
        /\b(?:Channel\.create|stored\.update)\(\s*\{([^}]*)\}/g
      ),
    ];
    assert.equal(writes.length, 2, 'one insert and one update');
    for (const [write, columns] of writes) {
      // Last, so no column spread before it decides.
      assert.match(columns, /\bactive: false,?\s*$/, write);
    }
    assert.equal((source.match(/\bactive:/g) ?? []).length, writes.length);
    assert.doesNotMatch(source, /\bChannel\.(update|bulkCreate|upsert)\(/);
  });

  test('a channel acquires its credential inside the gate', () => {
    const connects = /connection\.connect\(/;
    assert.deepEqual(filesMatching(connects), ['lib/channels.ts']);
    assert.ok(
      gates(code('lib/channels.ts')).some((text) => {
        return connects.test(text);
      })
    );
  });

  test('a stored channel is activated only in lib/channels.ts', () => {
    assert.deepEqual(filesMatching(/\bdb\.Channel\.(update|increment)\(/), [
      'lib/channels.ts',
    ]);
  });
});
