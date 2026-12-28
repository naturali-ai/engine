import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { actors } from './actors';
import { assertNotMinted } from './addressActor';
import { generateLinkCode, hashLinkCode } from './channelLinkCode';
import { definitionOf } from './channelRecords';
import type { Transaction } from './dbTransaction';

const log = createDebug('naturali-engine:channel-links');

export type ChannelLinkRow = InstanceType<(typeof db)['ActorChannelLink']>;

/** A link whose actor was not deleted. */
export type OwnedLinkRow = ChannelLinkRow & { actorId: number };

const owned = (link: ChannelLinkRow | null): OwnedLinkRow | null => {
  const isOwned = (row: ChannelLinkRow): row is OwnedLinkRow => {
    return row.actorId !== null;
  };
  return link !== null && isOwned(link) ? link : null;
};

/** How long a code may be sent, and then how long its question may be answered. */
export const LINK_TTL_MS = 10 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CODES_PER_ACTOR_PER_DAY = 20;
const GUESSES_PER_HOUR = 5;
/** Longer than any limit counts back. */
const KEPT_MS = 2 * DAY_MS;

/** The project's channel, when a person can write to it alone. */
const linkableChannel = async (args: {
  projectId: number;
  channelPublicId: string;
}) => {
  const channel = await db.Channel.findOne({
    where: { publicId: args.channelPublicId, projectId: args.projectId },
  });
  if (!channel) {
    throw new DomainError(
      'CHANNEL_NOT_FOUND',
      `Channel '${args.channelPublicId}' not found in this project.`
    );
  }
  const { connection, surfaces } = definitionOf(channel);
  const { config } = channel;
  const reachable = surfaces.some(({ audience, name }) => {
    if (audience !== 'one') return false;
    return connection.reaches?.({ config, surface: name }) ?? true;
  });
  if (!channel.active || !reachable) {
    throw new DomainError(
      'CHANNEL_NOT_LINKABLE',
      `Channel '${channel.publicId}' takes no direct message.`
    );
  }
  return channel;
};

/**
 * Issues a code that links the address sending it on the channel to the actor.
 * The actor's earlier requests on the channel end, a question asked included.
 */
export const issueChannelLinkCode = async (args: {
  projectId: number;
  actorPublicId: string;
  channelPublicId: string;
}) => {
  log('issueChannelLinkCode: actor=%s', args.actorPublicId);
  const { projectId } = args;
  const channel = await linkableChannel(args);
  const actor = await actors.getByPublicId({
    id: args.actorPublicId,
    projectIds: [projectId],
  });
  const actorDbId = actor.id as number;
  const channelDbId = channel.id as number;
  const code = generateLinkCode();
  const now = Date.now();
  const expiresAt = new Date(now + LINK_TTL_MS);
  await db.sequelize.transaction(async (transaction: Transaction) => {
    // One at a time per actor, so requests at once cannot pass the limit.
    await db.Actor.findByPk(actorDbId, { transaction, lock: true });
    await assertNotMinted({
      actorDbId,
      actorId: actor.publicId,
      transaction,
    });
    const issued = await db.ActorChannelLink.count({
      where: {
        actorId: actorDbId,
        createdAt: { [Op.gt]: new Date(now - DAY_MS) },
      },
      transaction,
    });
    if (issued >= CODES_PER_ACTOR_PER_DAY) {
      throw new DomainError(
        'CHANNEL_LINK_CODE_LIMIT',
        `An actor gets ${CODES_PER_ACTOR_PER_DAY} channel link codes a day.`,
        { limit: CODES_PER_ACTOR_PER_DAY }
      );
    }
    await db.ActorChannelLink.update(
      { expiresAt: new Date(now) },
      {
        where: {
          actorId: actorDbId,
          channelId: channelDbId,
          status: ['issued', 'confirming'],
          expiresAt: { [Op.gt]: new Date(now) },
        },
        transaction,
      }
    );
    await db.ActorChannelLink.create(
      {
        projectId,
        channelId: channelDbId,
        actorId: actorDbId,
        codeHash: hashLinkCode({ projectId, code }),
        expiresAt,
      },
      { transaction }
    );
  });
  const { composeUrl } = definitionOf(channel);
  return {
    channel_id: channel.publicId,
    code,
    url: composeUrl?.({ config: channel.config, text: code }) ?? null,
    expires_at: expiresAt,
  };
};

/** Gives a live code to the one address that sent it first; `null` for any other. */
export const claimLinkCode = async (args: {
  projectId: number;
  channelDbId: number;
  identifier: string;
  code: string;
  askedInboundId: number;
  transaction: Transaction;
}): Promise<OwnedLinkRow | null> => {
  const { projectId, transaction } = args;
  const codeHash = hashLinkCode({ projectId, code: args.code });
  const now = Date.now();
  const [claimed] = await db.ActorChannelLink.update(
    {
      status: 'confirming',
      identifier: args.identifier,
      askedInboundId: args.askedInboundId,
      expiresAt: new Date(now + LINK_TTL_MS),
    },
    {
      where: {
        projectId,
        channelId: args.channelDbId,
        codeHash,
        status: 'issued',
        actorId: { [Op.ne]: null },
        expiresAt: { [Op.gt]: new Date(now) },
      },
      transaction,
    }
  );
  if (claimed === 0) return null;
  return owned(
    await db.ActorChannelLink.findOne({ where: { codeHash }, transaction })
  );
};

/** Ends a code others may have read, whichever channel of the project it is for. */
export const burnLinkCode = async (args: {
  projectId: number;
  code: string;
}): Promise<void> => {
  const [burned] = await db.ActorChannelLink.update(
    { status: 'spent' },
    { where: { codeHash: hashLinkCode(args), status: 'issued' } }
  );
  log('burnLinkCode: projectId=%d burned=%d', args.projectId, burned);
};

/** The question an address was last asked on a channel and has not answered. */
export const openQuestionOf = async (args: {
  channelDbId: number;
  identifier: string;
}): Promise<OwnedLinkRow | null> => {
  return owned(
    await db.ActorChannelLink.findOne({
      where: {
        channelId: args.channelDbId,
        identifier: args.identifier,
        status: 'confirming',
      },
      order: [['id', 'DESC']],
    })
  );
};

/** The link an address said yes to, on any channel, that is not finished. */
export const bindingLinkOf = (args: {
  projectId: number;
  identifier: string;
}): Promise<ChannelLinkRow | null> => {
  return db.ActorChannelLink.findOne({
    where: {
      projectId: args.projectId,
      identifier: args.identifier,
      status: 'binding',
    },
    order: [['id', 'DESC']],
  });
};

/** Ends every question the address has not answered. */
export const closeQuestions = async (args: {
  channelDbId: number;
  identifier: string;
  transaction?: Transaction;
}): Promise<void> => {
  await db.ActorChannelLink.update(
    { status: 'spent' },
    {
      where: {
        channelId: args.channelDbId,
        identifier: args.identifier,
        status: 'confirming',
      },
      transaction: args.transaction,
    }
  );
};

export const guessedTooOften = async (args: {
  channelDbId: number;
  identifier: string;
  transaction: Transaction;
}): Promise<boolean> => {
  const guesses = await db.ChannelLinkGuess.count({
    where: {
      channelId: args.channelDbId,
      identifier: args.identifier,
      guessedAt: { [Op.gt]: new Date(Date.now() - HOUR_MS) },
    },
    transaction: args.transaction,
  });
  return guesses >= GUESSES_PER_HOUR;
};

/** Deletes what no limit counts, nobody can answer and has nothing to erase. */
export const purgeChannelLinks = async (args?: {
  now?: Date;
}): Promise<number> => {
  const now = args?.now ?? new Date();
  const before = { [Op.lt]: new Date(now.getTime() - KEPT_MS) };
  const links = await db.ActorChannelLink.destroy({
    where: { createdAt: before, status: { [Op.ne]: 'binding' } },
  });
  const guesses = await db.ChannelLinkGuess.destroy({
    where: { guessedAt: before },
  });
  log('purgeChannelLinks: links=%d guesses=%d', links, guesses);
  return links + guesses;
};
