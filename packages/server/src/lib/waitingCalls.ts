/**
 * The calls of a conversation a decision holds or answers, found by the
 * `pending_decision` result each got, and the outcome of one as the model
 * reads it: a call and its result, which no participant and no model can write
 * as text.
 */
import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type { AgentNotice } from './agentNotice';
import { proposedCallName } from './agentToolApproval';
import { isPlainObject } from './plainObject';
import { toolReferences } from './resourceReferences';
import { type PublicMessages, splitVendorOptions } from './vendorOptions';

const PENDING_STATUS = 'pending_decision';

export type WaitingCall = {
  decisionId: string;
  toolName: string;
  input: unknown;
};

const partsOf = (
  messages: readonly unknown[]
): Array<Record<string, unknown>> => {
  return messages.flatMap((message) => {
    return isPlainObject(message) && Array.isArray(message.content)
      ? message.content.filter(isPlainObject)
      : [];
  });
};

const pendingDecisionOf = (part: Record<string, unknown>): string | null => {
  if (part.type !== 'tool-result' || !isPlainObject(part.output)) return null;
  const { value } = part.output;
  return isPlainObject(value) &&
    value.status === PENDING_STATUS &&
    typeof value.decision_id === 'string'
    ? value.decision_id
    : null;
};

/** The calls of one stored turn that got a pending decision as their result. */
export const waitingCallsOf = (responseMessages: unknown): WaitingCall[] => {
  if (!Array.isArray(responseMessages)) return [];
  const parts = partsOf(responseMessages);
  return parts.flatMap((part) => {
    const decisionId = pendingDecisionOf(part);
    if (decisionId === null || typeof part.toolName !== 'string') return [];
    const call = parts.find((candidate) => {
      return (
        candidate.type === 'tool-call' &&
        candidate.toolCallId === part.toolCallId
      );
    });
    return [{ decisionId, toolName: part.toolName, input: call?.input }];
  });
};

type DecisionRow = InstanceType<(typeof db)['Decision']>;

/**
 * The call as the conversation of the turn that made it stores it, which a
 * replaced contact session does not. Undefined while that turn still runs.
 */
const storedCall = async (
  row: DecisionRow
): Promise<WaitingCall | undefined> => {
  const generation = row.sourceId
    ? await db.Generation.findOne({
        where: { publicId: row.sourceId },
        attributes: ['conversationId'],
      })
    : null;
  if (!generation?.conversationId) return undefined;
  const { sequelize } = db;
  const turns = await db.ConversationMessage.findAll({
    where: {
      conversationId: generation.conversationId,
      [Op.and]: sequelize.where(
        sequelize.cast(sequelize.col('response_messages'), 'text'),
        { [Op.like]: `%${row.publicId}%` }
      ),
    },
    attributes: ['responseMessages'],
    order: [['position', 'DESC']],
  });
  return turns
    .flatMap(({ responseMessages }) => {
      return waitingCallsOf(responseMessages);
    })
    .find(({ decisionId }) => {
      return decisionId === row.publicId;
    });
};

/** The call rebuilt from the decision's row; a question's names no tool. */
const proposedCall = async (row: DecisionRow): Promise<WaitingCall> => {
  const { proposedAction: proposal, publicId: decisionId } = row;
  if (!proposal) return { decisionId, toolName: 'decision', input: {} };
  const tool = await toolReferences.find({
    id: proposal.toolId,
    projectId: row.projectId,
    reach: 'shares',
  });
  return {
    decisionId,
    toolName: proposedCallName({ proposal, tool }),
    input: proposal.arguments,
  };
};

/**
 * The outcome a notice carries as a call and its result, after a user turn so
 * that every provider accepts the order. Undefined when it carries none.
 */
export const outcomeMessages = async (
  notice: AgentNotice
): Promise<PublicMessages | undefined> => {
  const { outcome } = notice;
  if (!outcome) return undefined;
  const { decisionId } = outcome;
  const row = await db.Decision.findOne({
    where: { publicId: decisionId },
    rejectOnEmpty: true,
  });
  const call = (await storedCall(row)) ?? (await proposedCall(row));
  const named = { toolCallId: `call_${decisionId}`, toolName: call.toolName };
  return splitVendorOptions({
    messages: [
      {
        role: 'user',
        content:
          'A decision one of your calls waited on has settled. Its result follows.',
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            ...named,
            input: outcome.editedArguments ?? call.input ?? {},
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            ...named,
            output: { type: 'json', value: outcome.result },
          },
        ],
      },
    ],
  }).messages;
};
