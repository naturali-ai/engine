import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../smoke-tests.sh', import.meta.url));

// A step that only warns passes with the feature it covers broken.
test('no step of the smoke script downgrades a failed check to a warning', () => {
  const warnings = readFileSync(SCRIPT, 'utf-8')
    .split('\n')
    .flatMap((line, index) => {
      return /echo\s+"WARN/i.test(line) ? [`${index + 1}: ${line.trim()}`] : [];
    });

  assert.deepEqual(warnings, []);
});
