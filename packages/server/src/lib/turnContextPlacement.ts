/**
 * A turn's playbook cases and injected knowledge change between turns, so ahead
 * of the conversation they put its history behind new bytes. They are noted in
 * that order, which every model accepts, and moved for a model that allows it.
 */
import type { LanguageModelMiddleware } from 'ai';

import {
  type CallMessage,
  type CallParams,
  type PreferredPrompt,
  preferringPrompt,
} from './preferredPrompt';
import {
  readPromptCachingConfig,
  withBreakpoint,
  withoutBreakpoint,
} from './promptCaching';
import {
  ENGINE_OPTIONS,
  type EngineNote,
  readEngineNote,
} from './vendorOptions';

type TurnMessage = {
  role: string;
  content: unknown;
  providerOptions?: Record<string, unknown>;
};

const placed = (
  message: TurnMessage,
  place: NonNullable<EngineNote['place']>
): TurnMessage => {
  return {
    ...message,
    providerOptions: {
      ...message.providerOptions,
      [ENGINE_OPTIONS]: { place },
    },
  };
};

/**
 * Notes a turn's context and the question it goes with. Only a caching turn
 * that ends in a user message has its context moved: a system message inside
 * the conversation must follow one.
 */
export const notingTurnContext = (args: {
  promptCaching: unknown;
  context: TurnMessage[];
  input: TurnMessage[];
}): { context: TurnMessage[]; input: TurnMessage[] } => {
  const { context, input } = args;
  const question = input.at(-1);
  if (
    context.length === 0 ||
    question?.role !== 'user' ||
    !readPromptCachingConfig(args.promptCaching).enabled
  ) {
    return { context, input };
  }
  return {
    context: context.map((message) => {
      return placed(message, 'turn_context');
    }),
    input: [...input.slice(0, -1), placed(question, 'turn_question')],
  };
};

const placeOf = (message: CallMessage): EngineNote['place'] => {
  return readEngineNote(message.providerOptions).place;
};

const isSystem = (message: CallMessage): boolean => {
  return message.role === 'system';
};

/** The user message the previous turn answered, where it left its mark. */
const previousQuestion = (history: CallMessage[]): CallMessage | undefined => {
  const answered = history.findLastIndex((message) => {
    return message.role === 'assistant';
  });
  return history.slice(0, Math.max(answered, 0)).findLast((message) => {
    return message.role === 'user';
  });
};

/**
 * The turn's context after the history, with three marks beside the step's own:
 * the system block, the previous question (a cache looks back a bounded number
 * of blocks, fewer than a long turn) and the last message the next turn sends.
 */
const contextAfterHistory = (params: CallParams): PreferredPrompt | null => {
  const at = params.prompt.findIndex((message) => {
    return placeOf(message) === 'turn_question';
  });
  if (at === -1) return null;
  const ahead = params.prompt.slice(0, at);
  const context = ahead.filter((message) => {
    return placeOf(message) === 'turn_context';
  });
  if (context.length === 0) return null;

  const own = ahead.filter((message) => {
    return placeOf(message) !== 'turn_context';
  });
  const system = own.filter(isSystem);
  const history = own.filter((message) => {
    return !isSystem(message);
  });
  const question = params.prompt[at];
  const injected = context.filter((message) => {
    return !isSystem(message);
  });
  const instructions = context.filter(isSystem);
  const marked = new Set([
    system.at(-1),
    previousQuestion(history),
    injected.length === 0 ? question : history.at(-1),
  ]);
  const mark = (message: CallMessage): CallMessage => {
    return marked.has(message) ? withBreakpoint(message) : message;
  };
  return {
    prompt: [
      ...system.map(withoutBreakpoint).map((message, index) => {
        return index === system.length - 1 ? withBreakpoint(message) : message;
      }),
      ...history.map(mark),
      ...injected.map(withoutBreakpoint),
      mark(question),
      ...instructions.map(withoutBreakpoint),
      ...params.prompt.slice(at + 1),
    ],
    providerOptions: {
      ...params.providerOptions,
      anthropic: {
        ...params.providerOptions?.anthropic,
        midConversationSystemMessages: true,
      },
    },
    otherwise: params.prompt,
  };
};

/** For a model that takes a system message inside the conversation. */
export const placingTurnContext: LanguageModelMiddleware = preferringPrompt({
  name: 'placingTurnContext',
  prefer: contextAfterHistory,
});
