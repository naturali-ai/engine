import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const LIB = fileURLToPath(
  new URL('../../packages/server/src/lib/', import.meta.url)
);

const source = (file) => {
  return stripComments(fs.readFileSync(path.join(LIB, file), 'utf-8'));
};

const body = (text, name) => {
  const start = text.indexOf(`const ${name} = `);
  assert.notEqual(start, -1, `${name} is not defined`);
  return text.slice(start, text.indexOf('\n};', start));
};

const count = (text, needle) => {
  return text.split(needle).length - 1;
};

const CHOKEPOINT = 'startDocumentIngestion';

/**
 * A worker may claim an ingest as soon as it commits and move its document to
 * `processing`, so a `202` read after that races it: the answer is read in the
 * transaction that enqueues, in one function every ingest route goes through.
 */
describe('async ingestion answers before it starts', () => {
  const ingestion = source('documentIngestion.ts');
  const chokepoint = body(ingestion, CHOKEPOINT);

  test(`only ${CHOKEPOINT} starts an ingest`, () => {
    for (const start of ['runIngestion(', 'enqueueIngestion(']) {
      assert.equal(count(ingestion, start), 1, start);
      assert.equal(count(chokepoint, start), 1, start);
    }
  });

  test(`${CHOKEPOINT} reads the answer in the transaction that enqueues`, () => {
    const enqueued = chokepoint.indexOf('enqueueIngestion(');
    const read = chokepoint.indexOf('toIngestedRecord({ docId, transaction })');
    const kicked = chokepoint.indexOf('kickIngestionWorker(');
    assert.ok(enqueued !== -1 && enqueued < read && read < kicked);
  });

  test('no ingest starts in memory', () => {
    const offenders = fs.readdirSync(LIB).filter((file) => {
      return (
        /^(document)?ingestion|^documentIngestion/i.test(file) &&
        /\bsetImmediate\(|\boutliveCaller\(/.test(source(file))
      );
    });
    assert.deepEqual(offenders, []);
  });
});

/** The columns an ingest writes, each conditional on the attempt. */
describe('an ingest writes its document only while it owns it', () => {
  test('only the attempt module writes a chunk or the document unfenced', () => {
    for (const file of [
      'documentIngestionCore.ts',
      'documentIngestionPipeline.ts',
      'documentIngestionWorker.ts',
    ]) {
      assert.doesNotMatch(
        source(file),
        /\bdoc\.update\(|\bdb\.(Document|DocumentChunk)\.(update|create|bulkCreate|destroy)\(/,
        file
      );
    }
  });
});
