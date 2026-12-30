import { db } from '../db';
import { createGeneration, type GenerationResult } from './agentGeneration';
import {
  type Answer,
  type InboundReason,
  settleInbound,
  settleWithAnswer,
} from './channelAnswers';
import { findAddress } from './channelConversations';
import type { ChannelTarget, OneshotReply } from './channelDefinition';
import { channelAuthority } from './channelGrant';
import { connectedChannel, definitionOf } from './channelRecords';
import {
  type InboundRow,
  type PlannedTurn,
  senderIdentifierOf,
  surfaceNamed,
} from './channelTurnRecord';
import {
  answerToMessage,
  besideMessage,
  readText,
  recordGeneration,
  type TurnRun,
} from './channelTurnRun';
import type { Citation } from './citationVerification';
import { getGenerationTranscript } from './generationTranscript';
import { callerToolContext } from './toolContext';

/** The author's actor when they already have one: a `oneshot` creates none. */
const existingAuthorActor = async (args: {
  row: InboundRow;
  turn: PlannedTurn;
}): Promise<string | null> => {
  const { channel } = args.row;
  const identifier = senderIdentifierOf({
    definition: definitionOf(channel),
    message: args.turn.message,
  });
  if (identifier === null) return null;
  const address = await findAddress({
    projectId: channel.projectId,
    identifier,
  });
  if (!address?.actorId) return null;
  const actor = await db.Actor.findByPk(address.actorId, {
    attributes: ['publicId'],
  });
  return actor?.publicId ?? null;
};

/** A thread's title: the start of the message it answers. */
export const threadTitle = (text: string): string => {
  const line = text.split('\n')[0].trim();
  return line.length > 90 ? `${line.slice(0, 89)}…` : line || '…';
};

/** Where a `oneshot`'s text goes: the message's own thread, or one it opens. */
const oneshotTarget = async (args: {
  row: InboundRow;
  turn: PlannedTurn;
}): Promise<ChannelTarget> => {
  const { row, turn } = args;
  const { message, oneshot } = turn;
  const { conversation } = surfaceNamed({
    definition: definitionOf(row.channel),
    name: message.surface,
  });
  const opens =
    oneshot.mode === 'thread' &&
    conversation.by === 'thread' &&
    message.thread === null;
  if (!opens) {
    return oneshot.mode === 'thread' && message.thread !== null
      ? { place: message.place, thread: message.thread }
      : besideMessage(turn);
  }
  return conversation.start({
    channel: connectedChannel(row.channel),
    message,
    title: threadTitle(turn.text),
  });
};

const calledTool = async (generationId: string): Promise<boolean> => {
  const { steps } = await getGenerationTranscript({ generationId });
  return steps.some((step) => {
    return step.tool_calls.length > 0;
  });
};

const reacts = (
  oneshot: OneshotReply
): oneshot is Extract<OneshotReply, { emoji: string }> => {
  return 'emoji' in oneshot;
};

type OneshotOutcome = {
  row: InboundRow;
  turn: PlannedTurn;
  generationId: string;
  text: string;
  citations: Citation[];
};

/** What a `oneshot` leaves the contact, or why nothing: its reply mode decides. */
const contentOf = async (
  args: OneshotOutcome
): Promise<Answer['content'] | InboundReason> => {
  const { citations, turn } = args;
  const { message, oneshot } = turn;
  const text = args.text.trim();
  if (oneshot.mode === 'none') return 'no_reply';
  if (reacts(oneshot) && (oneshot.mode === 'react' || !text)) {
    return (await calledTool(args.generationId))
      ? { type: 'reaction', emoji: oneshot.emoji, message }
      : 'empty_answer';
  }
  return text ? { type: 'text', text, citations } : 'empty_answer';
};

/** Answers a `oneshot` as its reply mode says. */
export const settleOneshot = async (args: OneshotOutcome): Promise<void> => {
  const { row, turn } = args;
  const ids = [row.id as number];
  const content = await contentOf(args);
  if (typeof content === 'string') {
    await settleInbound({
      ids,
      outcome: { status: 'unanswered', reason: content },
    });
    return;
  }
  const target =
    content.type === 'text'
      ? await oneshotTarget({ row, turn })
      : besideMessage(turn);
  await settleWithAnswer({
    ids,
    outcome: { status: 'answered' },
    answer: answerToMessage({ row, turn, target, content }),
  });
};

const outcomeOf = ({
  id,
  output,
}: GenerationResult): Omit<OneshotOutcome, 'row' | 'turn'> => {
  return {
    generationId: id,
    text: output?.content ?? '',
    citations: output?.citations?.citations ?? [],
  };
};

/** Runs the agent once, with no session and nothing created for the contact. */
export const runOneshot = async (args: {
  row: InboundRow;
  turn: PlannedTurn;
}): Promise<TurnRun> => {
  const { row, turn } = args;
  const { channel } = row;
  const { agentId } = turn;
  if (agentId === null) throw new Error('a one-shot turn names its agent');
  const actorId = await existingAuthorActor(args);
  const content = await readText({ row, turn, actorId });
  if (content === null) return 'settled';
  const result = await createGeneration({
    agentId,
    runProjectId: channel.projectId,
    messages: [{ role: 'user', content }],
    authority: await channelAuthority({ channel, agentId }),
    actorId: actorId ?? undefined,
    // A kind's bag, whose identity keys the turn strips.
    toolContext: callerToolContext(turn.toolContext ?? undefined),
    onRecorded: recordGeneration([row.id as number]),
  });
  if (result instanceof ReadableStream) {
    throw new Error('a one-shot turn never streams');
  }
  if (result.status === 'requires_action') return 'paused';
  await settleOneshot({ row, turn, ...outcomeOf(result) });
  return 'settled';
};
