import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const code = (file) => {
  return stripComments(fs.readFileSync(file, 'utf-8'));
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  });

const filesMatching = (pattern) => {
  return sourceFiles
    .filter((entry) => {
      return pattern.test(code(path.join(srcDir, entry)));
    })
    .sort();
};

/**
 * A stored or served message never carries `providerOptions`: they are lifted
 * beside it by `splitVendorOptions` and rejoined only where a model call is
 * built (`lib/vendorOptions.ts`).
 */
describe('vendor options', () => {
  test('a public message shape is produced only by splitVendorOptions', () => {
    assert.deepEqual(filesMatching(/\bas PublicMessages\b/), [
      'lib/vendorOptions.ts',
    ]);
  });

  test('providerOptions is named only where a model call is built', () => {
    assert.deepEqual(filesMatching(/\bproviderOptions\b/), [
      // The SDK's catalog of a model's options.
      'lib/anthropicConversation.ts',
      // The prompt a call sends, nearest the vendor.
      'lib/boundReasoning.ts',
      // The system message's cache breakpoint, lifted into `instructions`.
      'lib/modelMessages.ts',
      // Cache breakpoints, placed on the call's messages.
      'lib/preferredPrompt.ts',
      'lib/promptCaching.ts',
      // Where a turn's own context goes, noted on its messages.
      'lib/turnContextPlacement.ts',
      'lib/vendorOptions.ts',
    ]);
  });

  test('stored vendor options rejoin a message only in a conversation replay', () => {
    assert.deepEqual(filesMatching(/\breplayStoredTurn\(/), [
      'lib/conversationHistory.ts',
    ]);
  });
});
