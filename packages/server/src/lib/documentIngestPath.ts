import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { normalizeCallerPath } from './filePaths';
import { type ContentReader, readerPathConditions } from './systemPathOwner';

const log = createDebug('naturali-engine:documents');

export const sourceFilename = (file: { filename?: string | null }): string => {
  return file.filename ?? 'document';
};

/** Where an ingest files its document: the source's filename under `pathPrefix`. */
export const ingestedDocumentPath = (args: {
  pathPrefix?: string;
  filename: string;
}): string => {
  return normalizeCallerPath(
    args.pathPrefix
      ? `${args.pathPrefix.replace(/\/$/, '')}/${args.filename}`
      : `/${args.filename}`
  );
};

/** A file an ingest names, with what its read is authorized on. */
export type IngestSource = {
  id: string;
  projectId: string;
  path: string | null;
  tags: Record<string, string> | null;
  systemTags: Record<string, string> | null;
  filename: string;
};

/**
 * The file an ingest of `fileId` reads, or `null` when the target project
 * holds no such file the reader reaches.
 */
export const findIngestSource = async (args: {
  fileId: string;
  projectPublicId: string;
  /** Whom the ingest serves (`systemPathOwner.ts`). */
  reader: ContentReader;
}): Promise<IngestSource | null> => {
  log(
    'findIngestSource: fileId=%s project=%s',
    args.fileId,
    args.projectPublicId
  );
  const file = await db.File.findOne({
    where: {
      publicId: args.fileId,
      [Op.and]: await readerPathConditions(args.reader),
    },
    attributes: ['publicId', 'filename', 'path', 'tags', 'systemTags'],
    include: [
      {
        model: db.Project,
        as: 'project',
        attributes: [],
        where: { publicId: args.projectPublicId },
      },
    ],
  });
  if (!file) return null;
  return {
    id: file.publicId,
    projectId: args.projectPublicId,
    path: file.path ?? null,
    tags: file.tags ?? null,
    systemTags: file.systemTags ?? null,
    filename: sourceFilename(file),
  };
};
