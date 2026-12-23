import createDebug from 'debug';

import { db } from '../db';
import { actionOf } from './channelActions';
import type { ContinuedTurn } from './channelTurnRecord';
import { waitForIdleSession } from './channelTurnRecovery';
import { enqueueTurn } from './channelTurns';
import type { Transaction } from './dbTransaction';
import { stableDigest } from './stableDigest';
import { storedAuthority, type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:channel-flow');

type Continuation = {
  sessionPublicId: string;
  initiatorGenerationId: string | null;
  message: string;
  authority: WorkAuthority | null;
  toolContext?: Record<string, string>;
};

/** The conversation a turn belongs to: its session's, or the one it answered. */
const conversationOf = async (args: Continuation) => {
  const include = [
    { model: db.Channel, as: 'channel' },
    { model: db.Address, as: 'address' },
  ];
  const session = await db.Session.findOne({
    where: { publicId: args.sessionPublicId },
    attributes: ['id'],
  });
  const current =
    session &&
    (await db.ChannelConversation.findOne({
      where: { sessionId: session.id as number },
      include,
    }));
  if (current) return current;
  // The session was replaced since: the message it answered names the dialogue.
  const answered = await db.ChannelInbound.findOne({
    where: { generationPublicId: args.initiatorGenerationId },
    include: [
      { model: db.ChannelConversation, as: 'channelConversation', include },
    ],
  });
  return answered?.channelConversation ?? null;
};

const authorOf = async (
  generationId: string | null
): Promise<string | null> => {
  if (!generationId) return null;
  const generation = await db.Generation.findOne({
    where: { publicId: generationId },
    attributes: ['id'],
    include: [
      { model: db.Actor, as: 'startedByActor', attributes: ['publicId'] },
    ],
  });
  return generation?.startedByActor?.publicId ?? null;
};

/**
 * Takes the continuation of a turn a channel began, so it runs in the
 * conversation's order and its answer is delivered. `false` leaves any other,
 * such as one an API caller's turn on the session began, and one that carries a
 * `tool_context`: a decision's may hold a person's credential and is never
 * stored, so that turn runs from memory once the session is idle.
 */
export const takeContinuation = async (
  args: Continuation
): Promise<boolean> => {
  if (args.authority?.principal.type !== 'channel') return false;
  const conversation = await conversationOf(args);
  if (!conversation) return false;
  if (args.toolContext && Object.keys(args.toolContext).length > 0) {
    if (conversation.sessionId !== null) {
      await waitForIdleSession(conversation.sessionId);
    }
    return false;
  }
  const { address, channel } = conversation;
  const turn: ContinuedTurn = {
    type: 'continuation',
    text: args.message,
    language: actionOf(address).language ?? actionOf(channel).language,
    initiatorGenerationId: args.initiatorGenerationId,
    actorId: await authorOf(args.initiatorGenerationId),
    authority: await storedAuthority({
      authority: args.authority,
      projectId: channel.projectId,
    }),
  };
  const digest = stableDigest(args.message).slice(0, 32);
  await db.sequelize.transaction(async (transaction: Transaction) => {
    const [row] = await db.ChannelInbound.bulkCreate(
      [
        {
          channelId: conversation.channelId,
          addressId: conversation.addressId,
          channelConversationId: conversation.id as number,
          source: 'continuation',
          dedupeKey: `continuation:${args.initiatorGenerationId}:${digest}`,
          turn,
        },
      ],
      { ignoreDuplicates: true, transaction }
    );
    const id = row.id as number | null;
    log('takeContinuation: session=%s row=%s', args.sessionPublicId, id);
    if (id === null) return;
    await enqueueTurn({
      inboundId: id,
      conversationId: conversation.id as number,
      transaction,
    });
  });
  return true;
};
