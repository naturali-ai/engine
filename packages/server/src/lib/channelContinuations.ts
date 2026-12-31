import createDebug from 'debug';

import { db } from '../db';
import { type QueuedNotice, sealNotice } from './agentNotice';
import { actionOf } from './channelActions';
import type { ContinuedTurn } from './channelTurnRecord';
import { enqueueTurn } from './channelTurns';
import type { Transaction } from './dbTransaction';
import { sealToolContext, sealValue } from './queuedSecrets';
import { stableDigest } from './stableDigest';
import { storedAuthority, type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:channel-flow');

type Continuation = {
  sessionPublicId: string;
  initiatorGenerationId: string | null;
  notice: QueuedNotice;
  authority: WorkAuthority | null;
  toolContext?: Record<string, string>;
  /** Names the continuation, so one handed over twice is stored once. */
  messageKey?: string;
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

/** The same for one continuation however often it is handed over. */
const keyOf = (args: Continuation): string => {
  if (args.messageKey) return args.messageKey;
  const digest = stableDigest(args.notice.text).slice(0, 32);
  return `continuation:${args.initiatorGenerationId}:${digest}`;
};

/**
 * Takes the continuation of a turn a channel began, so it runs in the
 * conversation's order and its answer is delivered. It answers once the turn is
 * stored: whoever hands it over drops its own copy then. `false` leaves any
 * other, such as one an API caller's turn on the session began.
 */
export const takeContinuation = async (
  args: Continuation
): Promise<boolean> => {
  if (args.authority?.principal.type !== 'channel') return false;
  const conversation = await conversationOf(args);
  if (!conversation) return false;
  const { address, channel } = conversation;
  const toolContext = sealToolContext(args.toolContext);
  const turn: ContinuedTurn = {
    type: 'continuation',
    language: actionOf(address).language ?? actionOf(channel).language,
    initiatorGenerationId: args.initiatorGenerationId,
    actorId: await authorOf(args.initiatorGenerationId),
    holdsCredential:
      toolContext !== null || args.authority.toolContext !== null,
    sealed: {
      ...sealNotice(args.notice),
      authority: sealValue(
        await storedAuthority({
          authority: args.authority,
          projectId: channel.projectId,
        })
      ),
      ...toolContext,
    },
  };
  await db.sequelize.transaction(async (transaction: Transaction) => {
    const [row] = await db.ChannelInbound.bulkCreate(
      [
        {
          channelId: conversation.channelId,
          addressId: conversation.addressId,
          channelConversationId: conversation.id as number,
          source: 'continuation',
          dedupeKey: keyOf(args),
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
