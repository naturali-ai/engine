/**
 * A turn's prompt, kept as what only the turn knows. The agent's instructions
 * render again from its archived version and the turn's clock, a
 * conversation's persona and the caller's messages are in `inputMessages`, and
 * the rest — what the turn added, system text and injected knowledge alike —
 * is its `system.json` (`traceStepStore.ts`).
 */
import createDebug from 'debug';

import { db } from '../db';
import { buildAllMessages } from './agentGenerationHelpers';
import type { TypedAgent } from './agentGenerationTypes';
import {
  type UnavailableTool,
  withUnavailableToolsNote,
} from './agentToolUnavailable';
import { withCitationInstruction } from './citations';
import {
  type GenerationClock,
  resolveInstructionTokens,
} from './instructionTemplates';
import {
  collectSystemInstructions,
  withoutSystemMessages,
} from './modelMessages';
import { isPlainObject } from './plainObject';
import { withPromptCacheBreakpoint } from './promptCaching';
import { readTurnSystem, writeTurnSystem } from './traceStepStore';
import { notingTurnContext } from './turnContextPlacement';

const log = createDebug('naturali-engine:turn-system-prompt');

export type TurnSystemAdditions = {
  /** Appended verbatim to the rendered instructions. */
  appended: string | null;
  /** Messages the turn inserted, each at its index in the sent prompt. */
  inserted: Array<{ index: number; content: string }>;
  /** Non-system messages the turn put ahead of the input, such as knowledge. */
  injected: TurnContextMessage[];
};

/** A message the turn builds itself, ahead of the caller's. */
export type TurnContextMessage = { role: string; content: string };

export type SystemMessage = { role: 'system'; content: string };

const systemContents = (messages: readonly unknown[]): string[] => {
  const instructions = collectSystemInstructions(messages);
  if (instructions === undefined) return [];
  if (typeof instructions === 'string') return [instructions];
  return instructions.map((message) => {
    return message.content;
  });
};

/**
 * What `sent` holds beyond `instructions` and `input`'s own system messages.
 * `sent` starts with the instructions (`buildAllMessages`).
 */
export const turnSystemAdditions = (args: {
  instructions: string | null;
  sent: readonly unknown[];
  input: readonly unknown[];
}): TurnSystemAdditions => {
  const sent = systemContents(args.sent);
  const personas = systemContents(args.input);
  const additions: TurnSystemAdditions = {
    appended: null,
    inserted: [],
    injected: [],
  };
  let index = 0;
  if (args.instructions && sent[0]?.startsWith(args.instructions)) {
    const rest = sent[0].slice(args.instructions.length);
    additions.appended = rest || null;
    index = 1;
  }
  let persona = 0;
  for (; index < sent.length; index += 1) {
    if (sent[index] === personas[persona]) {
      persona += 1;
    } else {
      additions.inserted.push({ index, content: sent[index] });
    }
  }
  return additions;
};

/**
 * The agent's rendered instructions, how to cite and the unavailable-tools
 * note, then `context`, then `input`; and what that prompt adds to the
 * instructions and `resolvedMessages`. Every message the turn builds itself
 * enters through `context`, so the record holds all of them.
 */
export const composeTurnMessages = (args: {
  typedAgent: TypedAgent;
  clock: GenerationClock;
  citesSources: boolean;
  unavailableTools: UnavailableTool[];
  connectionNotice: boolean;
  resolvedMessages: Array<{ role: string; content: unknown }>;
  context: TurnContextMessage[];
  /** `resolvedMessages` as sent (attached files labelled for citation). */
  input: Array<{ role: string; content: unknown }>;
}) => {
  const instructions = resolveInstructionTokens({
    instructions: args.typedAgent.instructions,
    clock: args.clock,
  });
  const leading = withCitationInstruction({
    instructions,
    citesSources: args.citesSources,
  });
  const noted = notingTurnContext({
    promptCaching: args.typedAgent.promptCaching,
    context: args.context,
    input: args.input,
  });
  const allMessages = withPromptCacheBreakpoint({
    promptCaching: args.typedAgent.promptCaching,
    leadsWithInstructions: Boolean(leading),
    // The note goes in before the marks are placed: one belongs at the end of
    // the system block, and the note is part of it.
    messages: withUnavailableToolsNote({
      messages: buildAllMessages(leading, [...noted.context, ...noted.input]),
      unavailableTools: args.unavailableTools,
      connectionNotice: args.connectionNotice,
    }),
  });
  return {
    allMessages,
    systemAdditions: {
      ...turnSystemAdditions({
        instructions,
        sent: allMessages,
        input: args.resolvedMessages,
      }),
      injected: withoutSystemMessages(args.context),
    },
  };
};

/** The system messages a turn sent, in order. */
export const composeSystemPrompt = (args: {
  instructions: string | null;
  additions: TurnSystemAdditions | null;
  input: readonly unknown[];
}): SystemMessage[] => {
  const contents = systemContents(args.input);
  if (args.instructions) {
    contents.unshift(args.instructions + (args.additions?.appended ?? ''));
  }
  // `turnSystemAdditions` records `inserted` in ascending index order.
  for (const { index, content } of args.additions?.inserted ?? []) {
    contents.splice(index, 0, content);
  }
  return contents.map((content) => {
    return { role: 'system', content };
  });
};

/**
 * The prompt the model received: its system messages, what the turn injected,
 * then the caller's messages.
 */
export const composeTurnInput = (args: {
  instructions: string | null;
  additions: TurnSystemAdditions | null;
  input: readonly unknown[];
}): unknown[] => {
  return [
    ...composeSystemPrompt(args),
    ...(args.additions?.injected ?? []),
    ...withoutSystemMessages(args.input),
  ];
};

const readContextMessages = (value: unknown): TurnContextMessage[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!isPlainObject(entry)) return [];
    const { role, content } = entry;
    if (typeof role !== 'string' || typeof content !== 'string') return [];
    return [{ role, content }];
  });
};

/** Narrows a stored `system.json`; null for anything else. */
const readTurnSystemAdditions = (
  value: unknown
): TurnSystemAdditions | null => {
  if (!isPlainObject(value) || !Array.isArray(value.inserted)) return null;
  const { appended } = value;
  if (appended !== null && typeof appended !== 'string') return null;
  const inserted = value.inserted.flatMap((entry: unknown) => {
    if (!isPlainObject(entry)) return [];
    const { index, content } = entry;
    if (typeof index !== 'number' || typeof content !== 'string') return [];
    return [{ index, content }];
  });
  return { appended, inserted, injected: readContextMessages(value.injected) };
};

/** Whether there is anything to store. */
const hasTurnSystemAdditions = (
  additions: TurnSystemAdditions | null
): additions is TurnSystemAdditions => {
  return (
    additions !== null &&
    (additions.appended !== null ||
      additions.inserted.length > 0 ||
      additions.injected.length > 0)
  );
};

/** Stores the turn's additions, when it made any, as its `system.json`. */
export const recordTurnSystem = async (args: {
  publicId: string;
  projectId: number;
  traceId: string;
  agentId: string;
  systemAdditions: TurnSystemAdditions | null;
}): Promise<void> => {
  if (!hasTurnSystemAdditions(args.systemAdditions)) return;
  log('recordTurnSystem: %s', args.publicId);
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['publicId'],
  });
  if (!project) return;
  await writeTurnSystem({
    target: {
      traceId: args.traceId,
      generationId: args.publicId,
      projectId: args.projectId,
      projectPublicId: project.publicId,
      agentId: args.agentId,
    },
    additions: args.systemAdditions,
  });
};

/** What the turn added; null when it stored nothing readable. */
export const loadTurnSystem = async (args: {
  projectId: number;
  traceId: string;
  generationId: string;
}): Promise<TurnSystemAdditions | null> => {
  return readTurnSystemAdditions(await readTurnSystem(args));
};
