/**
 * The calls of a conversation a decision holds or a generation outlived, found
 * by the `pending_decision` or `running` result each got, and the outcome of
 * one as the model reads it: a call and its result, which no participant and
 * no model can write as text.
 */
import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type {
  DecisionOutcome,
  GenerationOutcome,
  QueuedNotice,
} from './agentNotice';
import { proposedCallName } from './agentToolApproval';
import { isPlainObject } from './plainObject';
import { toolReferences } from './resourceReferences';
import { type PublicMessages, splitVendorOptions } from './vendorOptions';

const PENDING_STATUS = 'pending_decision';
const RUNNING_STATUS = 'running';

export type WaitingCall = {
  decisionId: string;
  toolName: string;
  input: unknown;
};

/** A call whose generation outlived it, answered with that generation running. */
export type StartedCall = {
  generationId: string;
  toolName: string;
  input: unknown;
};

/** The result a call gets for the generation it started that still runs. */
export const runningGenerationResult = (args: {
  generationId: string;
  traceId: string | null;
}): Record<string, unknown> => {
  return {
    status: RUNNING_STATUS,
    generation_id: args.generationId,
    trace_id: args.traceId,
    message:
      'The generation is still running. Its outcome reaches you as a tool result once it settles; do not start it again.',
  };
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

/** The id a result names under `key` when its status is `status`. */
const resultId = (args: { status: string; key: string }) => {
  return (part: Record<string, unknown>): string | null => {
    if (part.type !== 'tool-result' || !isPlainObject(part.output)) {
      return null;
    }
    const { value } = part.output;
    if (!isPlainObject(value) || value.status !== args.status) return null;
    const id = value[args.key];
    return typeof id === 'string' ? id : null;
  };
};

const pendingDecisionOf = resultId({
  status: PENDING_STATUS,
  key: 'decision_id',
});
const runningGenerationOf = resultId({
  status: RUNNING_STATUS,
  key: 'generation_id',
});

/** The calls of one stored turn whose result `idOf` names an id in. */
const callsAnswered = (
  responseMessages: unknown,
  idOf: (part: Record<string, unknown>) => string | null
): Array<{ id: string; toolName: string; input: unknown }> => {
  if (!Array.isArray(responseMessages)) return [];
  const parts = partsOf(responseMessages);
  return parts.flatMap((part) => {
    const id = idOf(part);
    if (id === null || typeof part.toolName !== 'string') return [];
    const call = parts.find((candidate) => {
      return (
        candidate.type === 'tool-call' &&
        candidate.toolCallId === part.toolCallId
      );
    });
    return [{ id, toolName: part.toolName, input: call?.input }];
  });
};

/** The calls of one stored turn that got a pending decision as their result. */
export const waitingCallsOf = (responseMessages: unknown): WaitingCall[] => {
  return callsAnswered(responseMessages, pendingDecisionOf).map(
    ({ id, ...call }) => {
      return { decisionId: id, ...call };
    }
  );
};

/** The calls of one stored turn that got a running generation as their result. */
export const startedCallsOf = (responseMessages: unknown): StartedCall[] => {
  return callsAnswered(responseMessages, runningGenerationOf).map(
    ({ id, ...call }) => {
      return { generationId: id, ...call };
    }
  );
};

type DecisionRow = InstanceType<(typeof db)['Decision']>;

/**
 * The stored turns of the conversation `generationId` ran in that name `id`,
 * latest first: the call as they store it, which a replaced contact session
 * does not. None while that turn still runs.
 */
const storedTurns = async (args: {
  generationId: string | null;
  id: string;
}): Promise<unknown[]> => {
  const generation = args.generationId
    ? await db.Generation.findOne({
        where: { publicId: args.generationId },
        attributes: ['conversationId'],
      })
    : null;
  if (!generation?.conversationId) return [];
  const { sequelize } = db;
  const turns = await db.ConversationMessage.findAll({
    where: {
      conversationId: generation.conversationId,
      [Op.and]: sequelize.where(
        sequelize.cast(sequelize.col('response_messages'), 'text'),
        { [Op.like]: `%${args.id}%` }
      ),
    },
    attributes: ['responseMessages'],
    order: [['position', 'DESC']],
  });
  return turns.map(({ responseMessages }) => {
    return responseMessages;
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

type SettledCall = { id: string; toolName: string; input: unknown };

const decisionCall = async (outcome: DecisionOutcome): Promise<SettledCall> => {
  const { decisionId } = outcome;
  const row = await db.Decision.findOne({
    where: { publicId: decisionId },
    rejectOnEmpty: true,
  });
  const turns = await storedTurns({
    generationId: row.sourceId,
    id: decisionId,
  });
  const call =
    turns.flatMap(waitingCallsOf).find((waiting) => {
      return waiting.decisionId === decisionId;
    }) ?? (await proposedCall(row));
  return {
    id: decisionId,
    toolName: call.toolName,
    input: outcome.editedArguments ?? call.input,
  };
};

/** The call that started the generation, as its parent's conversation stores it. */
const generationCall = async (
  outcome: GenerationOutcome
): Promise<SettledCall> => {
  const { generationId } = outcome;
  const child = await db.Generation.findOne({
    where: { publicId: generationId },
    attributes: ['reportsToGenerationId'],
    rejectOnEmpty: true,
  });
  const turns = await storedTurns({
    generationId: child.reportsToGenerationId,
    id: generationId,
  });
  const call = turns.flatMap(startedCallsOf).find((started) => {
    return started.generationId === generationId;
  });
  return {
    id: generationId,
    toolName: call?.toolName ?? 'create-agent-generation',
    input: call?.input,
  };
};

const LEADS = {
  decision:
    'A decision one of your calls waited on has settled. Its result follows.',
  generation:
    'A generation one of your calls started has settled. Its result follows.',
};

/**
 * The outcome a notice carries as a call and its result, after a user turn so
 * that every provider accepts the order. Undefined for a notice of text alone.
 */
export const outcomeMessages = async (
  notice: QueuedNotice
): Promise<PublicMessages | undefined> => {
  const { outcome } = notice;
  if (outcome === null) return undefined;
  const [lead, call] =
    'decisionId' in outcome
      ? [LEADS.decision, await decisionCall(outcome)]
      : [LEADS.generation, await generationCall(outcome)];
  const named = { toolCallId: `call_${call.id}`, toolName: call.toolName };
  return splitVendorOptions({
    messages: [
      { role: 'user', content: lead },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', ...named, input: call.input ?? {} }],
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
