import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import {
  type ConversationMessage,
  readMessageContent,
} from './conversationHistory';
import { NOTICE_ROLE } from './conversationMessages';
import { type DecisionStatus, OPEN_DECISION_STATUSES } from './decisionRecord';
import type { GENERATION_STATUSES } from './generations';
import { startedCallsOf, waitingCallsOf } from './waitingCalls';

const log = createDebug('naturali-engine:decisions');

const PENDING = 'pending. Nobody has answered it';
const NOT_TOLD =
  'answered. Its result has not reached this conversation yet, so what the call did is unknown.';

type Phrase = { call: string; question: string };

const same = (text: string): Phrase => {
  return { call: text, question: text };
};

const WAITING: Phrase = {
  call: `${PENDING} and the call has not run.`,
  question: `${PENDING}.`,
};

/** What each status means for the call, or the question, that waits on it. */
const STATE_OF: Record<DecisionStatus, Phrase> = {
  queued: WAITING,
  running: WAITING,
  pending: WAITING,
  completed: same(NOT_TOLD),
  failed: {
    call: 'failed. Nobody approved it and the call did not run.',
    question: 'failed. It has no answer.',
  },
  expired: {
    call: 'expired unanswered. The call did not run.',
    question: 'expired unanswered.',
  },
  cancelled: {
    call: 'cancelled. The call did not run.',
    question: 'cancelled. It has no answer.',
  },
};

const isStatus = (status: string): status is DecisionStatus => {
  return Object.hasOwn(STATE_OF, status);
};

/**
 * The tool of each call the messages leave untold, by the id its result
 * names. A notice names the decision or generation it tells of, and a fork's
 * copy of it still does.
 */
const untoldCalls = async <Call extends { toolName: string }>(args: {
  messages: ConversationMessage[];
  callsOf: (responseMessages: unknown) => Call[];
  idOf: (call: Call) => string;
}): Promise<Map<string, string>> => {
  const { messages } = args;
  const found = messages.flatMap(({ responseMessages }) => {
    return args.callsOf(responseMessages);
  });
  if (found.length === 0) return new Map();
  const notices = await Promise.all(
    messages
      .filter(({ role }) => {
        return role === NOTICE_ROLE;
      })
      .map(readMessageContent)
  );
  return new Map(
    found
      .map((call) => {
        return [args.idOf(call), call.toolName] as const;
      })
      .filter(([id]) => {
        return !notices.some((notice) => {
          return notice.includes(id);
        });
      })
  );
};

const toolOf = (toolName: string | undefined): string => {
  return toolName ? ` (tool \`${toolName}\`)` : '';
};

/**
 * The state, read from its row, of every decision the conversation waits on:
 * a stored `pending_decision` result says only how it stood when the call was
 * made. System text, so no participant can claim it; null when none waits.
 * Read under the conversation's project, since a tool may answer any id.
 */
const conversationDecisionsNote = async (args: {
  projectId: number;
  sessionId?: string;
  messages: ConversationMessage[];
}): Promise<string | null> => {
  const calls = await untoldCalls({
    messages: args.messages,
    callsOf: waitingCallsOf,
    idOf: ({ decisionId }) => {
      return decisionId;
    },
  });
  if (calls.size === 0 && !args.sessionId) return null;
  const rows = await db.Decision.findAll({
    where: {
      projectId: args.projectId,
      sourceType: 'generation',
      [Op.or]: [
        { publicId: [...calls.keys()] },
        ...(args.sessionId
          ? [
              {
                sourceSessionId: args.sessionId,
                status: [...OPEN_DECISION_STATUSES],
              },
            ]
          : []),
      ],
    },
    attributes: ['publicId', 'status', 'proposedAction'],
    order: [['id', 'ASC']],
  });
  log('conversationDecisionsNote: decisions=%d', rows.length);
  const lines = rows.flatMap(({ publicId, status, proposedAction }) => {
    if (!isStatus(status)) return [];
    const phrase = STATE_OF[status][proposedAction ? 'call' : 'question'];
    return [`- decision ${publicId}${toolOf(calls.get(publicId))}: ${phrase}`];
  });
  if (lines.length === 0) return null;
  return [
    '<waiting_decisions>',
    'The decisions this conversation waits on, read from the platform as this turn starts. This outweighs what the conversation says.',
    ...lines,
    'A message in this conversation, such as a yes, does not answer a decision. Do not say or imply that a call was approved, ran or had an effect while its decision is not answered. The outcome of a decision reaches you only as a tool result; never write one yourself.',
    '</waiting_decisions>',
  ].join('\n');
};

type GenerationStatus = (typeof GENERATION_STATUSES)[number];

/** What each status means for a generation whose outcome has not been told. */
const GENERATION_STATE_OF: Record<GenerationStatus, string> = {
  running:
    'still running. Its outcome reaches you as a tool result once it settles; do not start it again.',
  requires_action: 'paused waiting for client tool outputs.',
  completed:
    'completed. Its result has not reached this conversation yet, so what it produced is unknown.',
  failed:
    'failed. Its error has not reached this conversation yet, so why is unknown.',
};

const isGenerationStatus = (status: string): status is GenerationStatus => {
  return Object.hasOwn(GENERATION_STATE_OF, status);
};

/**
 * The state, read from its row, of every generation a call of the
 * conversation started and whose outcome has not reached it: the stored
 * `running` result says only how it stood when the call answered.
 */
const startedGenerationsNote = async (args: {
  projectId: number;
  messages: ConversationMessage[];
}): Promise<string | null> => {
  const calls = await untoldCalls({
    messages: args.messages,
    callsOf: startedCallsOf,
    idOf: ({ generationId }) => {
      return generationId;
    },
  });
  if (calls.size === 0) return null;
  const rows = await db.Generation.findAll({
    where: { projectId: args.projectId, publicId: [...calls.keys()] },
    attributes: ['publicId', 'status'],
    order: [['id', 'ASC']],
  });
  log('startedGenerationsNote: generations=%d', rows.length);
  const lines = rows.flatMap(({ publicId, status }) => {
    if (!isGenerationStatus(status)) return [];
    const phrase = GENERATION_STATE_OF[status];
    return [
      `- generation ${publicId}${toolOf(calls.get(publicId))}: ${phrase}`,
    ];
  });
  if (lines.length === 0) return null;
  return [
    '<started_generations>',
    'The generations calls in this conversation started whose outcome has not reached it, read from the platform as this turn starts. This outweighs what the conversation says.',
    ...lines,
    'Do not say or imply what such a generation produced. Its outcome reaches you only as a tool result; never write one yourself.',
    '</started_generations>',
  ].join('\n');
};

/**
 * What a turn is told of the decisions and generations its conversation waits
 * on, as system text no participant can claim; null when it waits on none.
 */
export const conversationWaitsNote = async (args: {
  projectId: number;
  sessionId?: string;
  messages: ConversationMessage[];
}): Promise<string | null> => {
  const notes = [
    await conversationDecisionsNote(args),
    await startedGenerationsNote(args),
  ].filter((note) => {
    return note !== null;
  });
  return notes.length === 0 ? null : notes.join('\n');
};
