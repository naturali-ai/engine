import { DataType } from '@ttoss/postgresdb';

import { db } from '../db';
import { notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import { mapDocument } from './documentMapper';
import { emitResourceEvent } from './eventBus';
import type { NaturaliEngineEventTypeFor } from './naturaliEngineEvents';
import { type ProjectScope } from './projectScope';
import { asSqlRow } from './sqlRow';

/**
 * How a document is loaded with the context every mapper and every lifecycle
 * event needs — its backing file and that file's project.
 *
 * Shared rather than repeated because a reader that loaded a document without
 * its project emits an event with no project on it, which the bus drops, and
 * the loss shows up only as a webhook that never fires.
 */

export type LoadedDoc = InstanceType<(typeof db)['Document']> & {
  file?: InstanceType<(typeof db)['File']> & {
    project?: InstanceType<(typeof db)['Project']>;
  };
};

const fileAndProjectInclude = () => {
  return [
    {
      model: db.File,
      as: 'file',
      include: [{ model: db.Project, as: 'project' }],
    },
  ];
};

/** The columns a model's default scope reads, each aliased to its attribute. */
const columnsOf = (args: {
  model: { options: { defaultScope?: unknown } };
  attributes: Record<string, { field?: string; type: unknown }>;
  table: string;
  prefix: string;
}): string[] => {
  const scope: { attributes?: { exclude?: string[] } } =
    typeof args.model.options.defaultScope === 'object'
      ? (args.model.options.defaultScope ?? {})
      : {};
  const excluded = scope.attributes?.exclude ?? [];
  return Object.entries(args.attributes).flatMap(([name, attribute]) => {
    if (excluded.includes(name)) return [];
    if (attribute.type instanceof DataType.VIRTUAL) return [];
    const field = attribute.field ?? name;
    return [`${args.table}."${field}" AS "${args.prefix}${name}"`];
  });
};

let loadedDocSelect: string | undefined;

/** Built once: the statement is the same for every document. */
const selectLoadedDoc = (): string => {
  loadedDocSelect ??= `SELECT ${[
    ...columnsOf({
      model: db.Document,
      attributes: db.Document.getAttributes(),
      table: 'd',
      prefix: '',
    }),
    ...columnsOf({
      model: db.File,
      attributes: db.File.getAttributes(),
      table: 'f',
      prefix: 'file.',
    }),
    ...columnsOf({
      model: db.Project,
      attributes: db.Project.getAttributes(),
      table: 'p',
      prefix: 'file.project.',
    }),
  ].join(', ')}
   FROM "documents" d
   JOIN "files" f ON f."id" = d."file_id"
   JOIN "projects" p ON p."id" = f."project_id"`;
  return loadedDocSelect;
};

/** `{ "file.path": x }` as `{ file: { path: x } }`. */
const nestRow = (row: Record<string, unknown>) => {
  const doc: Record<string, unknown> = {};
  const file: Record<string, unknown> = {};
  const project: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('file.project.')) project[key.slice(13)] = value;
    else if (key.startsWith('file.')) file[key.slice(5)] = value;
    else doc[key] = value;
  }
  return { ...doc, file: { ...file, project } };
};

/**
 * Plain SQL built once, then the instances built from the row: the same
 * instances a hydrating `findOne` gives, at a third of its CPU.
 */
const findLoadedDoc = async (args: {
  where: { publicId: string } | { id: number };
  projectIds?: ProjectScope;
  transaction?: Transaction;
}): Promise<LoadedDoc | null> => {
  const [column, key] =
    'publicId' in args.where
      ? ['public_id', args.where.publicId]
      : ['id', args.where.id];
  const scoped = args.projectIds !== undefined;
  const [rows] = await db.sequelize.query(
    `${selectLoadedDoc()} WHERE d."${column}" = $key${
      scoped ? ' AND f."project_id" = ANY($projectIds)' : ''
    } LIMIT 1`,
    {
      bind: scoped ? { key, projectIds: args.projectIds } : { key },
      transaction: args.transaction,
    }
  );
  if (rows.length === 0) return null;
  return db.Document.build(nestRow(asSqlRow(rows[0])), {
    raw: true,
    isNewRecord: false,
    include: fileAndProjectInclude(),
  }) as LoadedDoc;
};

export const fetchDocumentWithContext = (
  publicId: string,
  projectIds?: ProjectScope
): Promise<LoadedDoc | null> => {
  return findLoadedDoc({ where: { publicId }, projectIds });
};

/** The internal id of the project a document's backing file belongs to. */
export const findDocumentProjectId = async (args: {
  id: string;
}): Promise<number> => {
  const doc = await db.Document.findOne({
    where: { publicId: args.id },
    attributes: ['id'],
    include: [
      { model: db.File, as: 'file', attributes: ['projectId'], required: true },
    ],
    rejectOnEmpty: notFound({ noun: 'Document', id: args.id }),
  });
  return doc.file.projectId;
};

export const fetchDocumentByIdWithContext = (
  id: number,
  transaction?: Transaction
): Promise<LoadedDoc | null> => {
  return findLoadedDoc({ where: { id }, transaction });
};

export const emitDocumentLifecycleEvent = async (args: {
  type: NaturaliEngineEventTypeFor<'document'>;
  doc: LoadedDoc;
  data: Record<string, unknown>;
  /** The path the document left, on a move. */
  previousPath?: string | null;
  transaction: Transaction;
}): Promise<void> => {
  const project = args.doc.file?.project;
  /* istanbul ignore next -- `file_id` is NOT NULL on a document and
     `project_id` NOT NULL on a file, and every caller loads both through
     `fileAndProjectInclude`, so this narrows the association's optional type
     rather than guarding a state a row can be in. */
  if (!project) return;
  await emitResourceEvent({
    transaction: args.transaction,
    type: args.type,
    projectId: project.id,
    projectPublicId: project.publicId,
    resourceType: 'document',
    resourceId: args.doc.publicId,
    path: args.doc.file?.path,
    previousPath: args.previousPath,
    data: args.data,
  });
};

/** Announces the document as an update left it, revived when it was withdrawn. */
export const announceUpdatedDocument = async (args: {
  doc: LoadedDoc;
  previousPath: string | null | undefined;
  revived: boolean;
  transaction: Transaction;
}): Promise<void> => {
  const { doc, transaction } = args;
  const event = { doc, data: mapDocument(doc), transaction };
  await emitDocumentLifecycleEvent({
    ...event,
    type: 'documents.updated',
    previousPath: args.previousPath,
  });
  if (args.revived) {
    await emitDocumentLifecycleEvent({ ...event, type: 'documents.restored' });
  }
};

/**
 * Chunks currently indexed for a document — the one count every response
 * naming `chunk_count` reports, so a poller and an ingest answer agree.
 */
export const countIndexedChunks = (args: {
  documentId: number;
  transaction?: Transaction;
}): Promise<number> => {
  return db.DocumentChunk.count({
    where: { documentId: args.documentId },
    transaction: args.transaction,
  });
};
