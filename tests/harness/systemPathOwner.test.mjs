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
  })
  .sort();

/** Reads a stored file, a document or its chunks. */
const READS =
  /\bdb\.(?:File|Document|DocumentChunk|DocumentVersion)\.(?:find|count|sum)\w*\(|\bmodel: db\.(?:File|Document)\b|\b(?:getDocument|getFile|downloadFile|getDocumentStatus)\(/;

/** States whom the read serves (`lib/systemPathOwner.ts`). */
const STATES_READER =
  /\b(?:readerPathConditions|readerReachesPath|collectionPathConditions|assertServedContent|servedReader)\(|\breader: ContentReader\b/;

/** What reads with no reader of its own, and why it needs none. */
const NEEDS_NO_READER = {
  'reads a row its caller was already admitted to': [
    'lib/contentBoundTags.ts',
    'lib/documentContent.ts',
    'lib/documentDeletion.ts',
    'lib/documentIngestion.ts',
    'lib/documentLoaders.ts',
    'lib/documentTags.ts',
    'lib/documentVersions.ts',
    'lib/documentWithdrawal.ts',
    'lib/fileRemoval.ts',
    'lib/fileTags.ts',
    'rest/v1/documentVersionRoutes.ts',
    'rest/v1/documents.ts',
  ],
  "reads a conversation's, generation's or case's own, gated with it": [
    'lib/conversationHistory.ts',
    'lib/conversationMessageDocument.ts',
    'lib/conversationMessageIdempotency.ts',
    'lib/conversationMessageWrites.ts',
    'lib/conversationMessages.ts',
    'lib/conversationRetrieval.ts',
    'lib/conversations.ts',
    'lib/generationTurn.ts',
    'lib/playbookExportRender.ts',
    'lib/playbookExports.ts',
    'lib/traceStepStore.ts',
    'lib/traces.ts',
  ],
  'reads what a turn already resolved for its reader': [
    'lib/attachedFileCitations.ts',
    'lib/channelDeliveries.ts',
    'lib/citations.ts',
    'lib/modelInputBoundary.ts',
  ],
  'the engine works on the row, and no request is answered with it': [
    'lib/channelMedia.ts',
    'lib/contentPurge.ts',
    'lib/documentIngestionAttempt.ts',
    'lib/documentIngestionCore.ts',
    'lib/documentIngestionPipeline.ts',
    'lib/documentIngestionRecovery.ts',
    'lib/fileDeletion.ts',
    'lib/fileLifetime.ts',
    'lib/filePathConflict.ts',
    'lib/ingestionCallback.ts',
    'lib/projectDependents.ts',
    'lib/systemFileRelease.ts',
  ],
  'reads a resource a formation filed at a path of its own': [
    'lib/formation-modules/documentsFormationModule.ts',
    'lib/formation-modules/filesFormationModule.ts',
  ],
  'answers whether an id exists, never its content': [
    'lib/resourceReferences.ts',
  ],
};

const systemModules = () => {
  const list = code('lib/filePaths.ts').match(
    /SYSTEM_MODULES = \[([^\]]*)\] as const/
  );
  assert.ok(list, 'lib/filePaths.ts declares SYSTEM_MODULES');
  return [...list[1].matchAll(/'([^']+)'/g)]
    .map((match) => {
      return match[1];
    })
    .sort();
};

/**
 * What the engine writes under `/.system/` belongs to whom its module says,
 * and every read of files or documents states whom it serves, so a request
 * serving an actor reaches no other's through any of them.
 */
describe('system path owner', () => {
  test('every system module says whose its directories are', () => {
    const registry = code('lib/systemPathOwner.ts').match(
      /DIRECTORY_OWNERS: \{[\s\S]*?\} = \{([\s\S]*?)\n\};/
    );
    assert.ok(registry, 'lib/systemPathOwner.ts declares the registry');
    const registered = [...registry[1].matchAll(/^ {2}([a-z-]+): /gm)]
      .map((match) => {
        return match[1];
      })
      .sort();
    assert.deepEqual(registered, systemModules());
  });

  test('every read of a file or document states its reader or needs none', () => {
    const undeclared = sourceFiles.filter((file) => {
      const source = code(file);
      return READS.test(source) && !STATES_READER.test(source);
    });
    assert.deepEqual(undeclared, Object.values(NEEDS_NO_READER).flat().sort());
  });

  test('the reserved root is lifted from a listing only for its reader', () => {
    const readers = sourceFiles.filter((file) => {
      return /\bnonSystemPathWhere\b/.test(code(file));
    });
    assert.deepEqual(readers, ['lib/systemPathScope.ts']);
  });

  test('the gate of each item refuses what its reader does not reach', () => {
    for (const [file, name] of [
      ['rest/v1/documentAccess.ts', 'gateDocument'],
      ['rest/v1/fileAccessRoutes.ts', 'ensureAllowed'],
    ]) {
      const source = code(file);
      const start = source.search(new RegExp(`const ${name} = `));
      assert.notEqual(start, -1, `${name} is not defined in ${file}`);
      assert.match(
        source.slice(start, source.indexOf('\n};', start)),
        /\bassertServedContent\(/
      );
    }
  });
});
