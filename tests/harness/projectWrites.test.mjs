import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const libDir = fileURLToPath(
  new URL('../../packages/server/src/lib/', import.meta.url)
);

/** The modules whose locks a stop, a decision or an observation waits for. */
const WRITERS = /^(?:supervision|observation|actionStop|legalHold)\w*\.ts$/;

/** Opens a transaction that nothing ends when its client goes silent. */
const OPENS = /\.\s*transaction\s*(?:<[^()]*>)?\s*\(/;

/** It takes no lock, so nobody waits for it. */
const LOCKLESS = ['supervisionPreview.ts'];

test('supervisions, observations and stops write through writeInProject', () => {
  const files = fs.readdirSync(libDir).filter((entry) => {
    return WRITERS.test(entry);
  });
  assert.ok(files.length > LOCKLESS.length);
  const opening = files.filter((entry) => {
    const source = fs.readFileSync(path.join(libDir, entry), 'utf-8');
    return OPENS.test(stripComments(source));
  });
  assert.deepEqual(opening, LOCKLESS);
});
