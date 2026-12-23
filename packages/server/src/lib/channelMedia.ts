import createDebug from 'debug';

import { db } from '../db';
import type {
  ChannelSurface,
  ConnectedChannel,
  InboundMedia,
  InboundMessage,
} from './channelDefinition';
import type { ChannelRow } from './channelRecords';
import { systemPath } from './filePaths';
import { deleteFile, upsertFileByPath } from './files';
import { loggableError } from './loggableError';
import { resolveSourcePages } from './sourcePageResolver';

const log = createDebug('naturali-engine:channel-flow');

/** Above this, a contact's media is not read. */
const MEDIA_MAX_BYTES = 25 * 1024 * 1024;

/** When media a crash left behind is deleted. */
const LEFTOVER_LIFETIME_MS = 60 * 60 * 1000;

const LABELS: readonly { matches: RegExp; label: string }[] = [
  { matches: /^audio\//, label: 'Voice message, transcribed' },
  { matches: /^image\//, label: 'Image, as read' },
  { matches: /^application\/pdf$/, label: 'File, as read' },
];

/** The content type without parameters, and how its text is labelled; `null` when none is read. */
const readableAs = (
  media: InboundMedia
): { contentType: string; label: string } | null => {
  const contentType = media.contentType.split(';')[0].trim().toLowerCase();
  const known = LABELS.find(({ matches }) => {
    return matches.test(contentType);
  });
  return known ? { contentType, label: known.label } : null;
};

type ReadMediaArgs = {
  channel: ChannelRow;
  connected: ConnectedChannel;
  surface: ChannelSurface;
  message: InboundMessage;
  /** Names the stored copies, so a retry writes over what it left. */
  inboundId: number;
  /** Who the conversion is metered against. */
  actorId: string | null;
};

/** The project's conversion of stored media, by its ingestion rules. */
const convert = async (
  args: ReadMediaArgs & { fileId: string }
): Promise<string> => {
  const file = await db.File.findOne({
    where: { publicId: args.fileId },
    rejectOnEmpty: true,
  });
  const source = await resolveSourcePages(file, {
    documentId: `channel-inbound-${args.inboundId}`,
    attemptId: `channel-inbound-${args.inboundId}`,
    endUser: { actorId: args.actorId },
    // Nobody asked for it: the converter runs under the rule's own grant.
    authority: null,
  });
  if (source.status === 'pending') {
    throw new Error('the converter deferred, and the contact is waiting');
  }
  return source.pages
    .map(({ text }) => {
      return text;
    })
    .join('\n\n')
    .trim();
};

const readOne = async (
  args: ReadMediaArgs & { media: InboundMedia; index: number }
): Promise<string | null> => {
  const { channel, connected, index, media, surface } = args;
  const readable = readableAs(media);
  if (!readable || !surface.downloadMedia) return null;
  const bytes = await surface.downloadMedia({
    channel: connected,
    media,
    maxBytes: MEDIA_MAX_BYTES,
  });
  if (bytes.length > MEDIA_MAX_BYTES) return null;
  const project = await db.Project.findByPk(channel.projectId, {
    attributes: ['publicId'],
    rejectOnEmpty: true,
  });
  const stored = await upsertFileByPath({
    projectId: channel.projectId,
    projectPublicId: project.publicId,
    path: systemPath({
      module: 'channels',
      leaf: `${channel.publicId}/${args.inboundId}/${index}`,
    }),
    fileBuffer: bytes,
    contentType: readable.contentType,
    filename: media.filename ?? `media-${index}`,
    lifetime: {
      expiresAt: new Date(Date.now() + LEFTOVER_LIFETIME_MS),
      deleteAfter: null,
    },
  });
  try {
    const text = await convert({ ...args, fileId: stored.id });
    return text ? `[${readable.label}]\n${text}` : null;
  } finally {
    await deleteFile({ id: stored.id });
  }
};

/**
 * What a contact's media says, as the text the agent reads: the project's
 * conversion of each, with the message's text as the caption. The media is
 * deleted once read and joins no knowledge. `null` when any of it cannot be
 * read, which the contact is told.
 */
export const readMedia = async (
  args: ReadMediaArgs
): Promise<string | null> => {
  const parts: string[] = [];
  for (const [index, media] of args.message.media.entries()) {
    const part = await readOne({ ...args, media, index }).catch(
      (error: unknown) => {
        log(
          'readMedia: channel=%s failed %o',
          args.channel.publicId,
          loggableError(error)
        );
        return null;
      }
    );
    if (part === null) return null;
    parts.push(part);
  }
  return parts.join('\n\n');
};
