import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

/**
 * What a deletion leaves after its commit (the files a module wrote under
 * `/.system/`, the stored bytes of a row) is queued in the deletion's own
 * transaction (`lib/fileRelease.ts`), so a process killed after the commit
 * leaves it to another. A release run any other way is lost with the process.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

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

const filesMatching = (pattern) => {
  return sources()
    .filter(({ text }) => {
      return pattern.test(text);
    })
    .map(({ file }) => {
      return file;
    })
    .sort();
};

test('the system file releases run only from the queue that commits with the delete', () => {
  assert.deepEqual(filesMatching(/\bSYSTEM_FILE_RELEASES\b/), [
    'lib/systemFileRelease.ts',
  ]);
});

test('stored bytes are deleted only by the release of their rows', () => {
  assert.deepEqual(
    filesMatching(/\.delete\(\s*\{\s*storagePath\b|\bdeleteStorageObjects\b/),
    ['lib/storageRelease.ts']
  );
});

test('step objects are listed only by the release of their traces', () => {
  assert.deepEqual(filesMatching(/\bfindTraceStepFiles\b/), [
    'lib/systemFileRelease.ts',
    'lib/traceStepStore.ts',
  ]);
});

test('a release is queued only by the modules that declare one', () => {
  assert.deepEqual(filesMatching(/\bqueueRelease\b/), [
    'lib/fileRelease.ts',
    'lib/storageRelease.ts',
    'lib/systemFileRelease.ts',
  ]);
});

test('each release takes the transaction of the delete it follows', () => {
  const declared = sources().flatMap(({ file, text }) => {
    return [
      ...text.matchAll(
        /export const (queueRelease|releaseSystemFiles|releaseStorageObjects)\b[^{]*\{([^}]*)\}/g
      ),
    ].map((match) => {
      return { file, name: match[1], args: match[2] };
    });
  });
  assert.deepEqual(
    declared
      .map(({ name }) => {
        return name;
      })
      .sort(),
    ['queueRelease', 'releaseStorageObjects', 'releaseSystemFiles']
  );
  for (const { args, file, name } of declared) {
    assert.match(
      args,
      /\btransaction: Transaction;/,
      `${file}: ${name} takes a required transaction`
    );
  }
});
