import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';
import {
  hasPolicyConstraints,
  referencesAssociation,
} from '@ttoss/iam-postgresdb';
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { ChunkStrategy } from './chunking';
import {
  chunkDocumentText,
  createDocumentTextFile,
  prepareDocumentChunkChanges,
  readDocumentText,
  readFileContent,
} from './documentContent';
import { type DocumentFiling, resolveDocumentFiling } from './documentFiling';
import { recoverStaleDocument } from './documentIngestionRecovery';
import {
  announceUpdatedDocument,
  emitDocumentLifecycleEvent,
  fetchDocumentByIdWithContext,
  fetchDocumentWithContext,
} from './documentLoaders';
import { mapDocument } from './documentMapper';
import { tagsAfterUpdate, writeDocumentUpdate } from './documentUpdateWrite';
import {
  buildDocumentConfigSnapshot,
  buildWithdrawnConfigSnapshot,
  documentVersionStore,
} from './documentVersionSnapshot';
import { assertDocumentUpdatable } from './documentWriteGuard';
import {
  askEmbeddingWrite,
  type EmbeddingWriteAsk,
} from './embeddingAdmission';
import { pathPrefixPattern } from './filePaths';
import { getStorageProvider } from './fileStorage';
import { assertCreatedDocumentMetadataValid } from './metadataSchemas';
import { emptyPage, paginatedList } from './pagination';
import type { PathWrite } from './pathWriteAccess';
import { registerResourceFieldMap } from './policyCompiler';
import type { RequestPrincipal } from './principals';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { toResourceRef } from './resourceVersions';
import {
  applyFilterWhere,
  compileStructuredWhere,
  type StructuredFilter,
} from './structuredFilter';
import { liveDocumentWhere, nonSystemPathWhere } from './systemPathScope';
import { newRecordSystemTags, type OperatorSystemTags } from './systemTags';
import { applyTagFilter, type SystemTags } from './tags';
import type { VersionedWrite } from './writePrecondition';

export {
  enqueueDocumentIngestion,
  reingestDocument,
} from './documentIngestion';
export { completeIngestionCallback } from './ingestionCallback';
export type {
  DocumentQueryConfig,
  QueryDocumentResult,
} from './knowledgeDocuments';

const log = createDebug('naturali-engine:documents');

registerResourceFieldMap({
  resourceType: 'document',
  publicIdColumn: { column: 'publicId' },
  pathColumn: { column: 'path', alias: 'file' },
  tagsColumn: { column: 'tags' },
});

/**
 * The listing roots at `Document`, so a raw comparison on the bag names that
 * alias. Sequelize qualifies the containment halves itself; only the ordering
 * fragments spell the column.
 */
const DOCUMENT_METADATA_COLUMN = 'Document.metadata';

/**
 * The rows a caller may see, as Sequelize options: the compiled policy, the
 * live-document and reserved-path exclusions, and the caller's own filters.
 * Shared with the export so a listing and a file of the same project never
 * disagree about which documents exist.
 */
export const buildDocumentQueryOptions = (args: {
  projectIds?: number[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  policyWhere?: Record<string, any>;
  pathPrefix?: string;
  /** Row ids of the neighbours a `?related_to=` filter resolved to. */
  relatedRowIds?: number[];
  tags?: Record<string, string>;
  metadataWhere: unknown[];
  includeWithdrawn?: boolean;
}) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const topLevelWhere: Record<string, any> = hasPolicyConstraints(
    args.policyWhere
  )
    ? { ...args.policyWhere }
    : {};
  if (!args.includeWithdrawn) Object.assign(topLevelWhere, liveDocumentWhere());
  if (args.relatedRowIds !== undefined) topLevelWhere.id = args.relatedRowIds;
  applyTagFilter({ where: topLevelWhere, tags: args.tags });
  applyFilterWhere({ where: topLevelWhere, fragments: args.metadataWhere });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const file: Record<string, any> = {};
  Object.assign(file, projectScopeWhere({ projectIds: args.projectIds }));
  if (args.pathPrefix !== undefined) {
    file.path = { [Op.like]: pathPrefixPattern(args.pathPrefix) };
  } else {
    Object.assign(file, nonSystemPathWhere());
  }
  const fileWhere = Reflect.ownKeys(file).length > 0 ? file : undefined;
  return {
    topLevelWhere,
    fileWhere,
    subQuery: referencesAssociation(args.policyWhere) ? false : undefined,
  };
};

export const listDocuments = async (args: {
  projectIds?: number[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  policyWhere?: Record<string, any>;
  /** Only documents filed under this directory (see `pathPrefixPattern`). */
  pathPrefix?: string;
  /** Only the documents these row ids name; an empty list narrows to nothing. */
  relatedRowIds?: number[];
  tags?: Record<string, string>;
  /** Structured question about the bag; see {@link compileStructuredWhere}. */
  metadata?: StructuredFilter;
  /** Withdrawn documents are left out unless the request asks for them. */
  includeWithdrawn?: boolean;
  limit?: number;
  cursor?: string;
}) => {
  if (args.projectIds !== undefined && args.projectIds.length === 0) {
    return emptyPage(args);
  }

  const metadataWhere = compileStructuredWhere({
    filter: args.metadata,
    column: DOCUMENT_METADATA_COLUMN,
  });

  const { topLevelWhere, fileWhere, subQuery } = buildDocumentQueryOptions({
    projectIds: args.projectIds,
    policyWhere: args.policyWhere,
    pathPrefix: args.pathPrefix,
    relatedRowIds: args.relatedRowIds,
    tags: args.tags,
    metadataWhere,
    includeWithdrawn: args.includeWithdrawn,
  });

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      projectIds: args.projectIds,
      pathPrefix: args.pathPrefix,
      relatedRowIds: args.relatedRowIds,
      tags: args.tags,
      metadata: args.metadata,
      includeWithdrawn: args.includeWithdrawn,
    },
    where:
      Reflect.ownKeys(topLevelWhere).length > 0 ? topLevelWhere : undefined,
    order: [['createdAt', 'ASC']],
    query: ({ where, limit, order }) => {
      return db.Document.findAll({
        where,
        include: [
          {
            model: db.File,
            as: 'file',
            where: fileWhere,
            include: [{ model: db.Project, as: 'project' }],
          },
        ],
        subQuery,
        order,
        limit,
      });
    },
    map: mapDocument,
  });
};

export const getDocumentSourceContent = async (args: {
  id: string;
}): Promise<string | null> => {
  const doc = await fetchDocumentWithContext(args.id);
  if (!doc) return null;
  return readFileContent(doc.file);
};

export const getDocument = async (args: {
  id: string;
  projectIds?: ProjectScope;
}) => {
  const doc = await fetchDocumentWithContext(args.id, args.projectIds);

  if (!doc) return null;

  await recoverStaleDocument(doc);

  return { ...mapDocument(doc), content: await readDocumentText(doc) };
};

/** The ask of a document write that embeds its chunks; `null` when it does not. */
const askDocumentEmbedding = (args: {
  projectId: number;
  embed?: boolean;
  embedAs: RequestPrincipal | null;
}): Promise<EmbeddingWriteAsk | null> => {
  if (args.embed === false) return Promise.resolve(null);
  return askEmbeddingWrite({
    projectId: args.projectId,
    principal: args.embedAs,
    work: 'The document write',
  });
};

/**
 * Archives version 1, the state the document was created in, so a later restore
 * has something to go back to and a withdrawal has content to restore from. It
 * is the write that completes the document, so its event is stored with it.
 */
const completeCreatedDocument = async (
  args: {
    doc: NonNullable<Awaited<ReturnType<typeof fetchDocumentByIdWithContext>>>;
    mapped: ReturnType<typeof mapDocument>;
    content: string;
  } & VersionedWrite
): Promise<void> => {
  const { doc, mapped } = args;
  await db.sequelize.transaction(async (transaction) => {
    await documentVersionStore.writeVersion({
      resourceDbId: doc.id as number,
      version: 1,
      config: buildDocumentConfigSnapshot({
        document: mapped,
        content: args.content,
      }),
      label: args.versionLabel,
      createdBy: args.createdBy,
      transaction,
    });
    await emitDocumentLifecycleEvent({
      type: 'documents.created',
      doc,
      data: mapped,
      transaction,
    });
  });
};

export const createDocument = async (
  args: {
    projectId: number;
    content: string;
    path?: string;
    filename?: string;
    title?: string;
    metadata?: Record<string, unknown>;
    tags?: Record<string, string>;
    /** The platform's provenance keys; never a caller's. */
    systemTags?: SystemTags;
    /** The operator's keys, replacing the prefixed ones of `systemTags`. */
    operatorSystemTags?: OperatorSystemTags;
    chunkStrategy?: ChunkStrategy;
    chunkSize?: number;
    chunkOverlap?: number;
    /** Files the document under the reserved root. See {@link DocumentFiling}. */
    system?: DocumentFiling;
    /** Off stores the chunks without vectors. See `persistChunks`. */
    embed?: boolean;
    /** Who the write's embedding acts as, asked about before anything is written. */
    embedAs: RequestPrincipal | null;
    /** Refuses a filing outside the caller's pins, before anything is written. */
    assertFiling?: (values: { path: string | null }) => void;
  } & VersionedWrite
) => {
  log('createDocument: projectId=%d', args.projectId);

  // Minted here rather than by the model hook: the reserved-root key contains
  // it, and the backing File row is written first.
  const publicId = generatePublicId(PUBLIC_ID_PREFIXES.document);
  const filing = resolveDocumentFiling({
    system: args.system,
    path: args.path,
    filename: args.filename,
    publicId,
  });
  args.assertFiling?.({ path: filing.normalizedPath });

  await assertCreatedDocumentMetadataValid({
    projectId: args.projectId,
    path: filing.normalizedPath,
    metadata: args.metadata ?? null,
  });

  const ask = await askDocumentEmbedding(args);

  const file = await createDocumentTextFile({
    projectId: args.projectId,
    content: args.content,
    normalizedPath: filing.normalizedPath,
    filename: filing.filename,
  });

  const doc = await db.Document.create({
    publicId,
    fileId: file.id,
    title: args.title ?? null,
    metadata: args.metadata ? args.metadata : null,
    tags: args.tags ?? null,
    systemTags: newRecordSystemTags({
      stamped: args.systemTags,
      incoming: args.operatorSystemTags,
    }),
    chunkStrategy: args.chunkStrategy ?? null,
    chunkSize: args.chunkSize ?? null,
    chunkOverlap: args.chunkOverlap ?? null,
  });

  await chunkDocumentText({
    documentId: doc.id as number,
    projectId: args.projectId,
    content: args.content,
    chunkStrategy: args.chunkStrategy,
    chunkSize: args.chunkSize,
    chunkOverlap: args.chunkOverlap,
    ask,
  });

  const created = await fetchDocumentByIdWithContext(doc.id as number);
  const mapped = mapDocument(created!);

  await completeCreatedDocument({ ...args, doc: created!, mapped });

  return mapped;
};

export const deleteDocument = async (args: { id: string }) => {
  const doc = await fetchDocumentWithContext(args.id);

  if (!doc) return null;

  const file = doc.file;
  if (file?.storagePath) {
    const provider = getStorageProvider({ storageType: file.storageType });
    await provider.delete({ storagePath: file.storagePath });
  }

  // Mapped before the delete: the event carries the document as it stood.
  const record = mapDocument(doc);
  // Archives are owned by their document, so they go first and no orphan row
  // is left behind. `DELETE` is the permanent act; withdrawal is the one that
  // keeps the history.
  await db.sequelize.transaction(async (transaction) => {
    await documentVersionStore.deleteVersions({
      resourceDbId: doc.id as number,
      transaction,
    });
    await doc.destroy({ transaction });
    if (doc.file) {
      await doc.file.destroy({ transaction });
    }
    await emitDocumentLifecycleEvent({
      type: 'documents.deleted',
      doc,
      data: record,
      transaction,
    });
  });

  return true;
};

export const updateDocument = async (
  args: {
    id: string;
    content?: string;
    /** `null` clears the field; absent leaves it as it is. */
    title?: string | null;
    path?: string | null;
    /** Who moves the document when `path` is stated. */
    pathWrite: PathWrite;
    metadata?: Record<string, unknown> | null;
    tags?: Record<string, string> | null;
    /** A restore's archived bag; see `tagsAfterUpdate`. */
    archivedTags?: Record<string, string> | null;
    operatorSystemTags?: OperatorSystemTags;
    chunkStrategy?: ChunkStrategy;
    chunkSize?: number;
    chunkOverlap?: number;
    /** Brings a withdrawn document back: the tombstone is the state replaced. */
    revivesWithdrawn?: boolean;
    /** Who a re-chunk's embedding acts as. */
    embedAs: RequestPrincipal | null;
  } & VersionedWrite
) => {
  const doc = await fetchDocumentWithContext(args.id);

  if (!doc) return null;
  const previousPath = doc.file?.path;

  await assertDocumentUpdatable({ ...args, doc });

  const currentContent = await readFileContent(doc.file);
  // Compared against the tombstone, not the content it hid: restoring the
  // version just before a withdrawal changes no content yet is a new state.
  const before = args.revivesWithdrawn
    ? buildWithdrawnConfigSnapshot()
    : buildDocumentConfigSnapshot({
        document: mapDocument(doc),
        content: currentContent,
      });
  const writeArgs = {
    ...args,
    tags: tagsAfterUpdate({ doc, update: args, currentContent }),
  };

  // Embedding calls out, so it runs before the transaction; every write runs
  // inside it, after the version is locked (`commitConfigChange`).
  const chunkChange = await prepareDocumentChunkChanges({
    doc,
    content: args.content,
    chunkStrategy: args.chunkStrategy,
    chunkSize: args.chunkSize,
    chunkOverlap: args.chunkOverlap,
    embedAs: args.embedAs,
  });

  let refreshed = doc;
  await documentVersionStore.commitConfigChange({
    resource: toResourceRef(doc),
    expectedVersion: args.expectedVersion,
    before,
    label: args.versionLabel,
    createdBy: args.createdBy,
    applyWrite: async ({ transaction }) => {
      await writeDocumentUpdate({
        doc,
        args: writeArgs,
        chunkChange,
        transaction,
      });

      refreshed = (await fetchDocumentByIdWithContext(
        doc.id as number,
        transaction
      ))!;

      return {
        row: refreshed,
        after: buildDocumentConfigSnapshot({
          document: mapDocument(refreshed),
          content: await readFileContent(refreshed.file),
        }),
      };
    },
    announce: ({ transaction }) => {
      return announceUpdatedDocument({
        doc: refreshed,
        previousPath,
        revived: args.revivesWithdrawn === true,
        transaction,
      });
    },
  });

  // Mapped after the commit so the response carries the bumped version.
  return mapDocument(refreshed);
};

export { getDocumentStatus } from './documentStatus';
