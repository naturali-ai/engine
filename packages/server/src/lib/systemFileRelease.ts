import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { releaseTurnDocument } from './documentDeletion';
import {
  pathPrefixPattern,
  type SystemModule,
  type SystemPath,
  systemPath,
} from './filePaths';
import { deleteFile } from './files';
import { deleteStorageObjects } from './fileStorage';

const log = createDebug('naturali-engine:systemFileRelease');

const RELEASE_BATCH = 50;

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
 * would leave them behind. Each release runs once the owner's rows are gone.
 */
export const SYSTEM_FILE_RELEASES = {
  // A contact's media, deleted once read: this takes what a crash left.
  channels: async (args: {
    projectId: number;
    channelPublicId: string;
  }): Promise<void> => {
    await releaseDirectory({
      projectId: args.projectId,
      directory: systemPath({ module: 'channels', leaf: args.channelPublicId }),
    });
  },
  // What a turn document's own conversation no longer holds goes; a message
  // of any other conversation only references it.
  conversations: async (args: { documentIds: number[] }): Promise<void> => {
    const documentIds = [...new Set(args.documentIds)];
    log('conversations: %d documents', documentIds.length);
    for (let start = 0; start < documentIds.length; start += RELEASE_BATCH) {
      const documents = await db.Document.findAll({
        where: { id: documentIds.slice(start, start + RELEASE_BATCH) },
        attributes: ['publicId'],
      });
      for (const document of documents) {
        await releaseTurnDocument({ id: document.publicId });
      }
    }
  },
  // `playbook_exports.file_id` does not take the file with the export.
  playbooks: async (args: {
    projectId: number;
    casePublicId: string;
  }): Promise<void> => {
    await releaseDirectory({
      projectId: args.projectId,
      directory: systemPath({ module: 'playbooks', leaf: args.casePublicId }),
    });
  },
  // The row goes before the object, so no read references bytes mid-delete.
  traces: async (args: { fileIds: number[] }): Promise<void> => {
    log('traces: %d files', args.fileIds.length);
    const files = await db.File.findAll({
      where: { id: args.fileIds },
      attributes: ['storagePath', 'storageType'],
    });
    await db.File.destroy({ where: { id: args.fileIds } });
    await deleteStorageObjects(
      files.map((file) => {
        return { storagePath: file.storagePath, storageType: file.storageType };
      })
    );
  },
} satisfies { [M in SystemModule]: (args: never) => Promise<void> };
