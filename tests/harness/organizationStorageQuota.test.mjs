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

const sourceFiles = (dir = '') => {
  return fs
    .readdirSync(path.join(srcDir, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const relative = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(relative);
      return entry.name.endsWith('.ts') ? [relative] : [];
    });
};

/** The body of `const <name> =`, up to the next top-level declaration. */
const functionBody = (file, name) => {
  const source = code(file);
  const start = source.search(new RegExp(`\\bconst ${name} =`));
  assert.notEqual(start, -1, `${file} declares ${name}`);
  const next = source.slice(start + 1).search(/\n(?:export )?const /);
  return source.slice(start, next === -1 ? undefined : start + 1 + next);
};

// A write that stores corpus bytes: a row of a measured table, or a file.
const CORPUS_WRITE =
  /\bdb\.(?:File|Document|DocumentChunk|Memory|MemoryEntry|CollectionItem|DatasetItem|EvalResult)\.(?:create|bulkCreate|upsert)\(|\bupsertFileByPath\(/;
const STORAGE_CHECK = /\bassert(?:StorageQuota|CorpusWriteQuotas)\(/;

/** Writers that check nothing themselves, each with who answers for them. */
const CHECKED_ELSEWHERE = {
  'lib/channelMedia.ts':
    "a contact's media, deleted once read: it stays in no project",
  'lib/chunking.ts': 'the chunks of a document whose writer checked',
  'lib/documentContent.ts': 'the content of a document whose writer checked',
  'lib/documents.ts':
    'its callers check: the routes, the formation module, document versions and ingestion',
  'lib/memoryWriteOutcome.ts':
    'a memory a generation writes mid-turn, which no cap refuses',
  'lib/traceStepStore.ts': "a trace's steps, the platform's own record",
};

const QUOTA_STORAGE = 'lib/quotaStorage.ts';

describe('organization storage quota', () => {
  test('every corpus write checks the storage caps or names who does', () => {
    const unchecked = sourceFiles().filter((file) => {
      const source = code(file);
      return (
        CORPUS_WRITE.test(source) &&
        !STORAGE_CHECK.test(source) &&
        !Object.hasOwn(CHECKED_ELSEWHERE, file)
      );
    });
    assert.deepEqual(
      unchecked,
      [],
      'A corpus write checks assertStorageQuota or assertCorpusWriteQuotas, or is listed in CHECKED_ELSEWHERE with its reason.'
    );
  });

  test('every CHECKED_ELSEWHERE entry still writes the corpus', () => {
    const stale = Object.keys(CHECKED_ELSEWHERE).filter((file) => {
      return !CORPUS_WRITE.test(code(file));
    });
    assert.deepEqual(stale, []);
  });

  test('the storage check evaluates the organization cap', () => {
    assert.match(
      functionBody(QUOTA_STORAGE, 'assertStorageQuota'),
      /\bevaluateStorageQuotas\(/
    );
    assert.match(
      functionBody(QUOTA_STORAGE, 'evaluateStorageQuotas'),
      /\bevaluateOrganizationStorageQuotas\(/
    );
  });

  test('only assertStorageQuota evaluates storage quotas outside its module', () => {
    const source = code(QUOTA_STORAGE);
    assert.doesNotMatch(
      source,
      /export const evaluate\w*StorageQuotas\b/,
      'A storage evaluator exported beside assertStorageQuota is a path around the organization cap.'
    );
    const readers = sourceFiles().filter((file) => {
      return (
        file !== QUOTA_STORAGE &&
        /metric:\s*'storage_bytes'/.test(code(file)) &&
        /\bdb\.Quota\.find/.test(code(file))
      );
    });
    assert.deepEqual(readers, []);
  });

  test('only the evaluations corpus is exempt from the organization cap', () => {
    const exempt = sourceFiles().filter((file) => {
      return /organizationCap:\s*'exempt'/.test(code(file));
    });
    assert.deepEqual(exempt, ['lib/evaluationDatasets.ts']);
  });
});
