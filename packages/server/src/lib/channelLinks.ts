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

/** The language of every line about a link: the app's, else the channel's. */
export const languageOfLink = (args: {
  link: ChannelLinkRow | null;
  channelLanguage: string | null;
}): string | null => {
  return args.link?.language ?? args.channelLanguage;
};

export const isOver = (question: { expiresAt: Date }): boolean => {
  return question.expiresAt.getTime() <= Date.now();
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
  language: string | null;
  bringCases: boolean;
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
        language: args.language,
        bringCases: args.bringCases,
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
  transaction: Transaction;
}): Promise<ChannelLinkRow | null> => {
  const { projectId, transaction } = args;
  const codeHash = hashLinkCode({ projectId, code: args.code });
  const [claimed] = await db.ActorChannelLink.update(
    { status: 'confirming', identifier: args.identifier },
    {
      where: {
        projectId,
        channelId: args.channelDbId,
        codeHash,
        status: 'issued',
        expiresAt: { [Op.gt]: new Date() },
      },
      transaction,
    }
  );
  if (claimed === 0) return null;
  return db.ActorChannelLink.findOne({ where: { codeHash }, transaction });
};

/** What of a chat its question speaks of: what a yes moves or erases. */
export type Stated = { cases: boolean; connections: boolean };

/** Records the question a claimed code is asked, from when it may be answered. */
export const recordQuestion = async (args: {
  link: ChannelLinkRow;
  askedInboundId: number;
  stated: Stated;
  transaction: Transaction;
}): Promise<void> => {
  const { askedInboundId, stated, transaction } = args;
  const expiresAt = new Date(Date.now() + LINK_TTL_MS);
  await args.link.update(
    {
      askedInboundId,
      casesStated: stated.cases,
      connectionsStated: stated.connections,
      expiresAt,
    },
    { transaction }
  );
};

/**
 * Ends a code others may have read, whichever channel of the project it is
 * for. Resolves its link; `null` for a code that was not waiting.
 */
export const burnLinkCode = async (args: {
  projectId: number;
  code: string;
}): Promise<ChannelLinkRow | null> => {
  const codeHash = hashLinkCode(args);
  const [burned] = await db.ActorChannelLink.update(
    { status: 'spent' },
    { where: { codeHash, status: 'issued' } }
  );
  log('burnLinkCode: projectId=%d burned=%d', args.projectId, burned);
  if (burned === 0) return null;
  return db.ActorChannelLink.findOne({ where: { codeHash } });
};

/** The question an address was last asked on a channel and has not answered. */
export const openQuestionOf = (args: {
  channelDbId: number;
  identifier: string;
}): Promise<ChannelLinkRow | null> => {
  return db.ActorChannelLink.findOne({
    where: {
      channelId: args.channelDbId,
      identifier: args.identifier,
      status: 'confirming',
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

/** Deletes what no limit counts and nobody can answer. */
export const purgeChannelLinks = async (args?: {
  now?: Date;
}): Promise<number> => {
  const now = args?.now ?? new Date();
  const before = { [Op.lt]: new Date(now.getTime() - KEPT_MS) };
  const links = await db.ActorChannelLink.destroy({
    where: { createdAt: before },
  });
  const guesses = await db.ChannelLinkGuess.destroy({
    where: { guessedAt: before },
  });
  log('purgeChannelLinks: links=%d guesses=%d', links, guesses);
  return links + guesses;
};
