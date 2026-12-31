import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import {
  type ConversationMessage,
  readMessageContent,
} from './conversationHistory';
import { NOTICE_ROLE } from './conversationMessages';
import { type DecisionStatus, OPEN_DECISION_STATUSES } from './decisionRecord';
import { waitingCallsOf } from './waitingCalls';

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
 * The tool of each call the messages leave pending, by its decision's id. A
 * notice names the decision it tells of, and a fork's copy of it still does.
 */
const untoldCalls = async (
  messages: ConversationMessage[]
): Promise<Map<string, string>> => {
  const waiting = messages.flatMap(({ responseMessages }) => {
    return waitingCallsOf(responseMessages);
  });
  if (waiting.length === 0) return new Map();
  const notices = await Promise.all(
    messages
      .filter(({ role }) => {
        return role === NOTICE_ROLE;
      })
      .map(readMessageContent)
  );
  return new Map(
    waiting
      .filter(({ decisionId }) => {
        return !notices.some((notice) => {
          return notice.includes(decisionId);
        });
      })
      .map(({ decisionId, toolName }) => {
        return [decisionId, toolName];
      })
  );
};

/**
 * The state, read from its row, of every decision the conversation waits on:
 * a stored `pending_decision` result says only how it stood when the call was
 * made. System text, so no participant can claim it; null when none waits.
 * Read under the conversation's project, since a tool may answer any id.
 */
export const conversationDecisionsNote = async (args: {
  projectId: number;
  sessionId?: string;
  messages: ConversationMessage[];
}): Promise<string | null> => {
  const calls = await untoldCalls(args.messages);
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
    const toolName = calls.get(publicId);
    const tool = toolName ? ` (tool \`${toolName}\`)` : '';
    const phrase = STATE_OF[status][proposedAction ? 'call' : 'question'];
    return [`- decision ${publicId}${tool}: ${phrase}`];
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
