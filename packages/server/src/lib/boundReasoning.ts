/**
 * Anthropic refuses reasoning under any prompt but the one it was issued under,
 * and the cache serves a turn only under those same bytes: one digest of them
 * decides whether a finished turn's reasoning is sent again.
 */
import { createHash, type Hash } from 'node:crypto';

import { VERSION as BEDROCK_SDK } from '@ai-sdk/amazon-bedrock';
import { VERSION as ANTHROPIC_SDK } from '@ai-sdk/anthropic';
import type { LanguageModelMiddleware } from 'ai';

import {
  type CallMessage,
  type CallParams,
  preferringPrompt,
} from './preferredPrompt';
import { hasCacheBreakpoint, isCacheBreakpoint } from './promptCaching';
import { ENGINE_OPTIONS, readEngineNote } from './vendorOptions';

type AssistantMessage = Extract<CallMessage, { role: 'assistant' }>;
type ReasoningPart = Extract<
  AssistantMessage['content'][number],
  { type: 'reasoning' }
>;
type WrapStream = NonNullable<LanguageModelMiddleware['wrapStream']>;
type StreamPart =
  Awaited<ReturnType<WrapStream>>['stream'] extends ReadableStream<infer Part>
    ? Part
    : never;
type ModelName = { provider: string; modelId: string };

/** Drops what a vendor does not bind: cache breakpoints and engine notes. */
const boundOptions = (value: object): object | undefined => {
  const vendors = Object.entries(value).flatMap(([vendor, options]) => {
    if (vendor === ENGINE_OPTIONS || typeof options !== 'object') return [];
    const kept = Object.entries(options ?? {}).filter(([option]) => {
      return !isCacheBreakpoint(option);
    });
    return kept.length === 0 ? [] : [[vendor, Object.fromEntries(kept)]];
  });
  return vendors.length === 0 ? undefined : Object.fromEntries(vendors);
};

const serialized = (value: unknown): string => {
  return JSON.stringify(value, (key, inner: unknown) => {
    if (inner instanceof Uint8Array) {
      return createHash('sha256').update(inner).digest('hex');
    }
    return key === 'providerOptions' &&
      typeof inner === 'object' &&
      inner !== null
      ? boundOptions(inner)
      : inner;
  });
};

const isReasoning = (part: { type: string }): part is ReasoningPart => {
  return part.type === 'reasoning';
};

/** A vendor binds a linked file's bytes, which the link does not hold still. */
const hasLinkedFile = (message: CallMessage): boolean => {
  if (message.role === 'system') return false;
  return message.content.some((part) => {
    if (part.type === 'file') return part.data.type === 'url';
    return (
      part.type === 'tool-result' &&
      part.output.type === 'content' &&
      part.output.value.some((item) => {
        return item.type === 'file' && item.data.type === 'url';
      })
    );
  });
};

/** Feeds a digest one message at a time, to be read at any point. */
const promptDigest = (args: { params: CallParams; model: ModelName }) => {
  const hash: Hash = createHash('sha256').update(
    serialized([
      // An SDK release may write the same prompt as other bytes.
      [ANTHROPIC_SDK, BEDROCK_SDK],
      args.model.provider,
      args.model.modelId,
      args.params.reasoning ?? null,
      args.params.tools ?? [],
    ])
  );
  let holds = true;
  return {
    add: (message: CallMessage): void => {
      holds &&= !hasLinkedFile(message);
      hash.update(serialized(message));
    },
    read: (): string | null => {
      return holds ? hash.copy().digest('hex') : null;
    },
  };
};

const finishedReasoning = (message: CallMessage): ReasoningPart[] => {
  if (message.role !== 'assistant') return [];
  return message.content.filter(isReasoning).filter((part) => {
    return readEngineNote(part.providerOptions).finished === true;
  });
};

/** As a finished turn's message replays with no reasoning: content alone. */
const contentAlone = (message: CallMessage): CallMessage[] => {
  if (finishedReasoning(message).length === 0) return [message];
  if (message.role !== 'assistant') return [message];
  const content = message.content.flatMap((part) => {
    return isReasoning(part) ? [] : [{ ...part, providerOptions: undefined }];
  });
  return content.length === 0 ? [] : [{ ...message, content }];
};

const replayable = (args: {
  params: CallParams;
  model: ModelName;
}): CallMessage[] => {
  const digest = promptDigest(args);
  return args.params.prompt.flatMap((message) => {
    const reasoning = finishedReasoning(message);
    const issuedUnder = reasoning.length === 0 ? null : digest.read();
    const kept = reasoning.every((part) => {
      return readEngineNote(part.providerOptions).issued_under === issuedUnder;
    })
      ? [message]
      : contentAlone(message);
    for (const sent of kept) digest.add(sent);
    return kept;
  });
};

/**
 * Sends the finished turns' reasoning whose prompt is unchanged, and leaves out
 * the rest: all of it when the model does not take it back (`binds`).
 */
export const replayingReasoning = (args: {
  binds: boolean;
  model: ModelName;
}): LanguageModelMiddleware => {
  return preferringPrompt({
    name: 'replayingReasoning',
    prefer: (params) => {
      const offered = params.prompt.some((message) => {
        return finishedReasoning(message).length > 0;
      });
      if (!offered) return null;
      const otherwise = params.prompt.flatMap(contentAlone);
      if (!args.binds || !hasCacheBreakpoint(params.prompt)) {
        return { prompt: otherwise, otherwise: null };
      }
      const prompt = replayable({ params, model: args.model });
      const replays = prompt.some((message) => {
        return finishedReasoning(message).length > 0;
      });
      return { prompt, otherwise: replays ? otherwise : null };
    },
  });
};

type ProviderMetadata = NonNullable<ReasoningPart['providerOptions']>;

const noted = (
  metadata: ProviderMetadata,
  issuedUnder: string
): ProviderMetadata => {
  return { ...metadata, [ENGINE_OPTIONS]: { issued_under: issuedUnder } };
};

const notedStreamPart = (part: StreamPart, digest: string): StreamPart => {
  if (
    part.type !== 'reasoning-start' &&
    part.type !== 'reasoning-delta' &&
    part.type !== 'reasoning-end'
  ) {
    return part;
  }
  // The signature arrives as metadata; a chunk without any keeps the last.
  return part.providerMetadata
    ? { ...part, providerMetadata: noted(part.providerMetadata, digest) }
    : part;
};

/** Notes, on the reasoning a call answers with, the prompt it was issued under. */
export const notingReasoningPrompt = (args: {
  model: ModelName;
}): LanguageModelMiddleware => {
  const issuedUnder = (params: CallParams): string | null => {
    if (!hasCacheBreakpoint(params.prompt)) return null;
    const digest = promptDigest({ params, model: args.model });
    for (const message of params.prompt) digest.add(message);
    return digest.read();
  };
  return {
    wrapGenerate: async ({ doGenerate, params }) => {
      const digest = issuedUnder(params);
      const result = await doGenerate();
      if (digest === null) return result;
      return {
        ...result,
        content: result.content.map((part) => {
          return part.type === 'reasoning' && part.providerMetadata
            ? {
                ...part,
                providerMetadata: noted(part.providerMetadata, digest),
              }
            : part;
        }),
      };
    },
    wrapStream: async ({ doStream, params }) => {
      const digest = issuedUnder(params);
      const result = await doStream();
      if (digest === null) return result;
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<StreamPart, StreamPart>({
            transform: (part, controller) => {
              controller.enqueue(notedStreamPart(part, digest));
            },
          })
        ),
      };
    },
  };
};
