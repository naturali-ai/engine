import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const lib = fileURLToPath(
  new URL('../../packages/server/src/lib', import.meta.url)
);

const PROCESS_TIME = /\bnew Date\(\s*\)|\bDate\.now\(/;

/** Two servers have two clocks, and what they record is compared. */
test('what is observed, decided or stopped takes the time of the database', () => {
  const files = fs.readdirSync(lib).filter((file) => {
    return /^(supervision|observation|actionStop|legalHold|databaseTime).*\.ts$/.test(
      file
    );
  });
  assert.ok(files.length > 10, 'the files moved: point this test at them');
  const hits = files.filter((file) => {
    return PROCESS_TIME.test(
      stripComments(fs.readFileSync(path.join(lib, file), 'utf-8'))
    );
  });
  assert.deepEqual(hits, []);
});
