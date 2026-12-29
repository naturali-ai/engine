import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { releaseTurnDocument } from './documentDeletion';
import {
  pathPrefixPattern,
  type SystemModule,
  type SystemPath,
  systemPath,
} from './filePaths';
import {
  declareRelease,
  fieldsOf,
  idList,
  listOf,
  queueRelease,
  type Release,
} from './fileRelease';
import { deleteFile } from './files';
import { destroyStoredFiles } from './storageRelease';
import { findTraceStepFiles } from './traceStepStore';

const log = createDebug('naturali-engine:systemFileRelease');

type TraceRef = { projectId: number; publicId: string };

const traceList = (value: unknown): TraceRef[] => {
  return listOf(value)
    .map(fieldsOf)
    .map((fields) => {
      return {
        projectId: Number(fields.projectId),
        publicId: String(fields.publicId),
      };
    });
};

/** Deletes what a module wrote under one directory of its own. */
const releaseDirectory = async (args: {
  projectId: number;
  directory: SystemPath;
}): Promise<void> => {
  const { directory } = args;
  log('releaseDirectory: %s', directory);
  const files = await db.File.findAll({
    where: {
      projectId: args.projectId,
      path: { [Op.like]: pathPrefixPattern(directory) },
    },
    attributes: ['publicId'],
  });
  for (const file of files) await deleteFile({ id: file.publicId });
};

/**
 * Deletes every turn document filed under a conversation that is gone, with no
 * list of them: what the interrupted delete of one left behind.
 */
export const releaseConversationDirectory = async (args: {
  projectId: number;
  conversationPublicId: string;
}): Promise<void> => {
  const { conversationPublicId, projectId } = args;
  log('releaseConversationDirectory: %s', conversationPublicId);
  const directory = systemPath({
    module: 'conversations',
    leaf: conversationPublicId,
  });
  const documents = await db.Document.findAll({
    attributes: ['publicId'],
    include: [
      {
        model: db.File,
        as: 'file',
        attributes: [],
        required: true,
        where: { projectId, path: { [Op.like]: pathPrefixPattern(directory) } },
      },
    ],
  });
  for (const { publicId } of documents) {
    await releaseTurnDocument({ id: publicId });
  }
};

/**
 * How each owner's delete releases what its module wrote under `/.system/`.
 * A caller cannot delete those files itself, so a module without an entry
 * would leave them behind. Each is queued with the delete of the owner's rows
 * (`releaseSystemFiles`), and runs once they are gone.
 */
type SystemReleaseArgs = {
  channels: { projectId: number; channelPublicId: string };
  conversations: { documentIds: number[] };
  playbooks: { projectId: number; casePublicId: string };
  traces: { fileIds: number[]; traces: TraceRef[] };
};

const SYSTEM_FILE_RELEASES: { [M in SystemModule]: Release } = {
  // A contact's media, deleted once read: this takes what a crash left.
  channels: declareRelease({
    kind: 'system_files.channels',
    run: async (args) => {
      await releaseDirectory({
        projectId: Number(args.projectId),
        directory: systemPath({
          module: 'channels',
          leaf: String(args.channelPublicId),
        }),
      });
    },
  }),
  // What a turn document's own conversation no longer holds goes; a message
  // of any other conversation only references it.
  conversations: declareRelease({
    kind: 'system_files.conversations',
    run: async (args) => {
      const documentIds = [...new Set(idList(args.documentIds))];
      log('conversations: %d documents', documentIds.length);
      const documents = await db.Document.findAll({
        where: { id: documentIds },
        attributes: ['publicId'],
      });
      for (const document of documents) {
        await releaseTurnDocument({ id: document.publicId });
      }
    },
  }),
  // `playbook_exports.file_id` does not take the file with the export.
  playbooks: declareRelease({
    kind: 'system_files.playbooks',
    run: async (args) => {
      await releaseDirectory({
        projectId: Number(args.projectId),
        directory: systemPath({
          module: 'playbooks',
          leaf: String(args.casePublicId),
        }),
      });
    },
  }),
  // The step objects are listed once the traces are gone or purged: a step
  // writer finding its trace so deletes what it wrote, so nothing lands after.
  traces: declareRelease({
    kind: 'system_files.traces',
    run: async (args) => {
      const fileIds = idList(args.fileIds);
      log('traces: %d files', fileIds.length);
      const files = await db.File.findAll({
        where: { id: fileIds },
        attributes: ['id', 'storagePath', 'storageType'],
      });
      const stepFiles = await findTraceStepFiles({
        traces: traceList(args.traces),
      });
      await destroyStoredFiles([...files, ...stepFiles]);
    },
  }),
};

/**
 * Queues the release of what `module` wrote for an owner, in the transaction
 * deleting the owner's rows; what it answers runs it once that commits. Each
 * list of the arguments is queued in parts, so an item stays bounded whatever
 * the owner holds.
 */
export const releaseSystemFiles = async <M extends SystemModule>(args: {
  module: M;
  args: SystemReleaseArgs[M];
  transaction: Transaction;
}): Promise<() => Promise<void>> => {
  log('releaseSystemFiles: %s', args.module);
  const fields = Object.entries(args.args);
  return queueRelease({
    release: SYSTEM_FILE_RELEASES[args.module],
    args: Object.fromEntries(
      fields.filter(([, value]) => {
        return !Array.isArray(value);
      })
    ),
    batched: Object.fromEntries(
      fields.filter((field): field is [string, unknown[]] => {
        return Array.isArray(field[1]);
      })
    ),
    transaction: args.transaction,
  });
};
