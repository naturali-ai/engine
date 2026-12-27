import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

/**
 * Deleting a document (`lib/documentDeletion.ts`) never answers `500` on a row
 * naming it: each model foreign key to `Document` has its fate here, and its
 * `onDelete` agrees.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const modelsDir = path.join(repoRoot, 'packages/postgresdb/src/models');

/** The `onDelete` each fate needs; null where `deleteDocument` clears the rows. */
const ON_DELETE = {
  /** Goes with the document. */
  cascades: 'CASCADE',
  /** Keeps its record; the pointer is cleared. */
  cleared: 'SET NULL',
  /** Deleted by `deleteDocument` before the document row. */
  deleted: null,
  /**
   * A turn document's messages are deleted with it
   * (`releaseMessagesNamingDocument`); any other is `409 DOCUMENT_HAS_MESSAGES`.
   */
  turn_deleted_or_refused: null,
};

/** Keyed `Model.column`. */
export const DOCUMENT_REFERENCES = {
  'ConversationMessage.documentId': 'turn_deleted_or_refused',
  'DocumentChunk.documentId': 'cascades',
  'DocumentRelation.fromDocumentId': 'cascades',
  'DocumentRelation.toDocumentId': 'cascades',
  'DocumentVersion.documentId': 'deleted',
  'UsageEvent.documentId': 'cleared',
};

const FOREIGN_KEY =
  /@ForeignKey\(\(\)\s*=>\s*\{\s*return Document;\s*\}\)\s*@Column\([\s\S]*?\)\s*declare (\w+)/g;
const WITH_BELONGS_TO =
  /@ForeignKey\(\(\)\s*=>\s*\{\s*return Document;\s*\}\)\s*@Column\([\s\S]*?\)\s*declare (\w+)[^\n]*\n\s*@BelongsTo\(([\s\S]*?)\)\s*declare/g;

/** Each `Model.column` with a foreign key to a document, and its `onDelete`. */
export const documentColumns = (modelSources) => {
  const columns = {};
  for (const [model, source] of Object.entries(modelSources)) {
    const code = stripComments(source);
    for (const match of code.matchAll(FOREIGN_KEY)) {
      columns[`${model}.${match[1]}`] = null;
    }
    for (const match of code.matchAll(WITH_BELONGS_TO)) {
      columns[`${model}.${match[1]}`] =
        match[2].match(/onDelete:\s*'([A-Z ]+)'/)?.[1] ?? null;
    }
  }
  return columns;
};

const modelSources = Object.fromEntries(
  fs
    .readdirSync(modelsDir)
    .filter((file) => {
      return file.endsWith('.ts') && file !== 'index.ts';
    })
    .map((file) => {
      return [
        file.replace(/\.ts$/, ''),
        fs.readFileSync(path.join(modelsDir, file), 'utf-8'),
      ];
    })
);

test('every foreign key to a document states its fate on document delete', () => {
  const columns = documentColumns(modelSources);
  assert.deepEqual(
    Object.keys(DOCUMENT_REFERENCES).sort(),
    Object.keys(columns).sort()
  );
  for (const [column, onDelete] of Object.entries(columns)) {
    assert.equal(onDelete, ON_DELETE[DOCUMENT_REFERENCES[column]], column);
  }
});

test('a new foreign key to a document is found with its onDelete', () => {
  const found = documentColumns({
    Widget: `
      @ForeignKey(() => {
        return Document;
      })
      @Column({ type: DataType.INTEGER, allowNull: false })
      declare sourceDocumentId: number;

      @BelongsTo(
        () => {
          return Document;
        },
        { onDelete: 'SET NULL' }
      )
      declare sourceDocument: Document;
    `,
    Gadget: `
      @ForeignKey(() => {
        return Document;
      })
      @Column({ type: DataType.INTEGER, allowNull: false })
      declare documentId: number;

      @BelongsTo(() => {
        return Document;
      })
      declare document: Document;
    `,
  });
  assert.deepEqual(found, {
    'Widget.sourceDocumentId': 'SET NULL',
    'Gadget.documentId': null,
  });
});

test('a document row is destroyed only by documentDeletion or its project delete', () => {
  const srcDir = path.join(repoRoot, 'packages/server/src');
  const destroying = fs
    .readdirSync(srcDir, { recursive: true })
    .filter((entry) => {
      return (
        entry.endsWith('.ts') &&
        !entry.endsWith('.test.ts') &&
        /\b(Document|doc|document)\.destroy\(/.test(
          stripComments(fs.readFileSync(path.join(srcDir, entry), 'utf-8'))
        )
      );
    })
    .sort();
  assert.deepEqual(destroying, [
    'lib/documentDeletion.ts',
    // A project delete takes every message and document in the project.
    'lib/projectDependents.ts',
  ]);
});
