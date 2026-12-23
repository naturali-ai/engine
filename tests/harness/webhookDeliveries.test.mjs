import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const srcDir = fileURLToPath(
  new URL('../../packages/server/src/', import.meta.url)
);

const sources = () => {
  return fs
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
};

const WRITES_ROW = /\bWebhookDelivery\s*\.\s*(?:create|bulkCreate|upsert)\b/;
const ENQUEUES = /\bqueue:\s*webhookDeliveryQueue\b/;

const filesMatching = (args) => {
  return args.sources
    .filter(({ text }) => {
      return args.pattern.test(text);
    })
    .map(({ file }) => {
      return file;
    });
};

describe('webhook deliveries', () => {
  test('one module writes a delivery, with the item that sends it', () => {
    assert.deepEqual(
      filesMatching({ sources: sources(), pattern: WRITES_ROW }),
      ['lib/webhookDeliveryQueue.ts']
    );
  });

  test('only it and the module running the queue name the queue', () => {
    assert.deepEqual(
      filesMatching({ sources: sources(), pattern: ENQUEUES }).sort(),
      ['lib/webhookDeliveryQueue.ts', 'lib/webhookDispatcher.ts']
    );
  });
});

describe('the check on fixtures', () => {
  test('a row written elsewhere is found', () => {
    const fixture = [
      { file: 'a.ts', text: 'await db.WebhookDelivery.create({});' },
      { file: 'b.ts', text: 'await db.WebhookDelivery\n  .bulkCreate([]);' },
      { file: 'c.ts', text: 'await db.WebhookDelivery.findOne({});' },
    ];
    assert.deepEqual(filesMatching({ sources: fixture, pattern: WRITES_ROW }), [
      'a.ts',
      'b.ts',
    ]);
  });
});
