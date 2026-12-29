import { randomUUID } from 'node:crypto';

import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { APPROVAL_QUESTION_NAME, approvalQuestionOf } from './approvalQuestion';
import { settleWithAnswer, writeAnswer } from './channelAnswers';
import { agreesTo } from './channelLinking';
import { closeQuestions, LINK_TTL_MS } from './channelLinks';
import { definitionOf } from './channelRecords';
import {
  acceptOnce,
  messageColumns,
  type Routing,
} from './channelRoutingSteps';
import { answerToConversation } from './channelTurnAnswer';
import { type ConversationRow, placeOf } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';
import { answerDecision, getAnswerable } from './decisionAnswer';
import type { DecisionRow } from './decisionRecord';
import type { RequestPrincipal } from './principals';

/**
 * Approving a held tool call from the direct chat whose turn proposed it. A
 * caller that may answer the decision asks it there in its own words, and only
 * a yes from the same actor, in time, approves it. A yes nobody asked for this
 * way is a message like any other.
 */

const log = createDebug('naturali-engine:channel-approvals');

type QuestionRow = InstanceType<(typeof db)['ChannelApprovalQuestion']>;

const notAskable = (row: DecisionRow, why: string): DomainError => {
  return new DomainError(
    'DECISION_NOT_ASKABLE',
    `Decision '${row.publicId}' cannot be asked in a chat: ${why}.`,
    { decision_id: row.publicId }
  );
};

/** The session whose turn proposed the call, and the chat it is held in. */
const conversationOf = async (row: DecisionRow) => {
  if (!approvalQuestionOf(row.questions) || row.sourceType !== 'generation') {
    throw notAskable(row, 'it holds no tool call');
  }
  const session = await db.Session.findOne({
    where: { publicId: row.sourceSessionId ?? '', projectId: row.projectId },
    attributes: ['id', 'actorId'],
  });
  const conversation =
    session &&
    ((await db.ChannelConversation.findOne({
      where: { sessionId: session.id as number },
      include: [
        { model: db.Channel, as: 'channel' },
        { model: db.Address, as: 'address' },
      ],
    })) as ConversationRow | null);
  if (!session || !conversation) {
    throw notAskable(row, 'no channel conversation proposed it');
  }
  return { conversation, sessionActorId: session.actorId };
};

/** The direct chat whose turn proposed the call, and its actor. */
const chatOf = async (
  row: DecisionRow
): Promise<{ conversation: ConversationRow; actorDbId: number }> => {
  const { conversation, sessionActorId } = await conversationOf(row);
  const { address, channel } = conversation;
  const { surface } = placeOf({
    definition: definitionOf(channel),
    identifier: address.identifier,
    surface: conversation.surface,
  });
  if (surface.audience === 'many') {
    throw notAskable(row, 'others read the conversation');
  }
  if (!channel.active) {
    throw notAskable(row, 'its channel is not active');
  }
  if (address.actorId === null || address.actorId !== sessionActorId) {
    throw notAskable(row, 'the chat speaks as another actor now');
  }
  return { conversation, actorDbId: address.actorId };
};

/** Asks a pending approval in its chat, ending any question left there. */
export const askApprovalInChat = async (args: {
  projectIds?: number[];
  id: string;
  text: string;
  principal: RequestPrincipal;
}): Promise<{ decision_id: string; expires_at: string }> => {
  const now = new Date();
  const row = await getAnswerable({ ...args, now });
  const { actorDbId, conversation } = await chatOf(row);
  const until = now.getTime() + LINK_TTL_MS;
  const expiresAt = new Date(
    Math.min(until, row.expiresAt?.getTime() ?? until)
  );
  const place = {
    channelId: conversation.channelId,
    addressId: conversation.addressId,
  };
  const messageKey = `approval:${row.publicId}:${randomUUID()}`;
  await db.sequelize.transaction(async (transaction: Transaction) => {
    // One question a chat: asks at once wait here for each other.
    await db.Address.findByPk(place.addressId, {
      attributes: ['id'],
      transaction,
      lock: transaction.LOCK.NO_KEY_UPDATE,
    });
    await db.ChannelApprovalQuestion.destroy({ where: place, transaction });
    // Else a yes to this one would answer whether to link or unlink the chat.
    await db.ChannelUnlinkQuestion.destroy({ where: place, transaction });
    await closeQuestions({
      channelDbId: place.channelId,
      identifier: conversation.address.identifier,
      transaction,
    });
    await db.ChannelApprovalQuestion.create(
      {
        ...place,
        actorId: actorDbId,
        decisionId: row.id as number,
        askedBy: args.principal,
        messageKey,
        expiresAt,
      },
      { transaction }
    );
    await writeAnswer({
      answer: answerToConversation({
        key: messageKey,
        channel: conversation.channel,
        conversation,
        answers: null,
        content: { type: 'text', text: args.text, citations: [] },
      }),
      transaction,
    });
  });
  log('askApprovalInChat: id=%s', row.publicId);
  return { decision_id: row.publicId, expires_at: expiresAt.toISOString() };
};

/** Approves as who asked, for the actor; `false` once it takes no answer. */
const approve = async (
  args: Routing & { question: QuestionRow }
): Promise<boolean> => {
  const { question, row } = args;
  const [decision, actor] = await Promise.all([
    db.Decision.findByPk(question.decisionId, { attributes: ['publicId'] }),
    db.Actor.findByPk(question.actorId, { attributes: ['publicId'] }),
  ]);
  if (!decision || !actor) return false;
  try {
    await answerDecision({
      projectIds: [row.channel.projectId],
      id: decision.publicId,
      answers: [{ name: APPROVAL_QUESTION_NAME, approved: true }],
      principal: {
        ...(question.askedBy as RequestPrincipal),
        actsFor: { type: 'actor', id: actor.publicId },
      },
      generationId: null,
    });
    return true;
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    log('approve: refused id=%s code=%s', decision.publicId, error.code);
    return false;
  }
};

/** Ends the yes with no line of its own: the turn it resumes answers. */
const settleYes = (
  args: Routing & { question: QuestionRow }
): Promise<void> => {
  const { address, message, question, row } = args;
  return acceptOnce({
    row,
    message,
    addressId: address?.publicId ?? null,
    sessionId: null,
    answer: (announce) => {
      return settleWithAnswer({
        ids: [row.id as number],
        outcome: { status: 'answered', reason: 'approval' },
        answer: null,
        also: async (transaction) => {
          await db.ChannelInbound.update(messageColumns(message), {
            where: { id: row.id as number },
            transaction,
          });
          await question.destroy({ transaction });
          await announce(transaction);
        },
      });
    },
  });
};

/**
 * Takes a yes to the approval its chat was asked. Resolves the routing of any
 * other message, which ends the question, or `null` for the yes it took.
 */
export const takeApprovalReply = async (
  routing: Routing
): Promise<Routing | null> => {
  const { address, row, surface } = routing;
  if (surface.audience === 'many' || !address) return routing;
  const question = await db.ChannelApprovalQuestion.findOne({
    where: { channelId: row.channelId, addressId: address.id as number },
  });
  if (!question) return routing;
  const approves =
    address.actorId === question.actorId &&
    (await agreesTo({ ...routing, asked: question })) &&
    (await approve({ ...routing, question }));
  if (!approves) {
    await question.destroy();
    return routing;
  }
  await settleYes({ ...routing, question });
  return null;
};

/** Deletes the questions nobody can answer. */
export const purgeApprovalQuestions = async (args?: {
  now?: Date;
}): Promise<number> => {
  const purged = await db.ChannelApprovalQuestion.destroy({
    where: { expiresAt: { [Op.lt]: args?.now ?? new Date() } },
  });
  log('purgeApprovalQuestions: purged=%d', purged);
  return purged;
};
