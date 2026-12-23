import type { LanguageModel, LanguageModelMiddleware } from 'ai';
import { wrapLanguageModel } from 'ai';
import createDebug from 'debug';

const log = createDebug('naturali-engine:model-input');

type CallParams = Parameters<
  NonNullable<LanguageModelMiddleware['transformParams']>
>[0]['params'];
type ForcingChoice = Extract<
  NonNullable<CallParams['toolChoice']>,
  { type: 'required' | 'tool' }
>;
type WrapStream = NonNullable<LanguageModelMiddleware['wrapStream']>;
type StreamResult = Awaited<ReturnType<WrapStream>>;
type StreamPart =
  StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;

/** Which of a model's calls its vendor refuses a forcing `tool_choice` on. */
export type ForcedToolRefusal = 'every_call' | 'reasoning_calls';

const instructionFor = (choice: ForcingChoice): string => {
  return choice.type === 'tool'
    ? `Before answering, call the \`${choice.toolName}\` tool. This step requires that call: an answer without it is rejected.`
    : 'Before answering, call one of the available tools. This step requires a tool call: an answer without one is rejected.';
};

const reasons = (params: CallParams): boolean => {
  return (
    params.reasoning !== undefined &&
    params.reasoning !== 'provider-default' &&
    params.reasoning !== 'none'
  );
};

const refusedChoice = (args: {
  params: CallParams;
  refusal: ForcedToolRefusal;
}): ForcingChoice | null => {
  const { params, refusal } = args;
  const choice = params.toolChoice;
  if (!params.tools?.length) return null;
  if (choice?.type !== 'required' && choice?.type !== 'tool') return null;
  return refusal === 'every_call' || reasons(params) ? choice : null;
};

/**
 * `auto`, not the vendor SDK's own downgrade: that one drops every tool but the
 * named one, and the tools open the cached prefix. The request goes in a user
 * message, last, because Bedrock takes no system message there.
 */
const asking = (args: {
  params: CallParams;
  choice: ForcingChoice;
}): CallParams => {
  log('asking: toolChoice=%o', args.choice);
  return {
    ...args.params,
    toolChoice: { type: 'auto' },
    prompt: [
      ...args.params.prompt,
      {
        role: 'user',
        content: [{ type: 'text', text: instructionFor(args.choice) }],
      },
    ],
  };
};

const unsigned = <T extends { type: string; providerMetadata?: unknown }>(
  part: T
): T => {
  if (!part.type.startsWith('reasoning')) return part;
  return { ...part, providerMetadata: undefined };
};

const unsignedStream = (result: StreamResult): StreamResult => {
  return {
    ...result,
    stream: result.stream.pipeThrough(
      new TransformStream<StreamPart, StreamPart>({
        transform: (part, controller) => {
          controller.enqueue(unsigned(part));
        },
      })
    ),
  };
};

/**
 * Asks for the tool a call forces where the vendor refuses the forcing; `ai`
 * still checks the answer against the forced `tool_choice`.
 *
 * A model refusing `every_call` binds its thinking to the exact messages before
 * it and the next step omits the request, so that thinking loses its signature,
 * which keeps it from being replayed. Budget thinking has no such binding.
 */
export const askingForForcedTool = (args: {
  model: LanguageModel;
  refusal: ForcedToolRefusal | null;
}): LanguageModel => {
  const { model, refusal } = args;
  if (refusal === null || typeof model === 'string') return model;
  const bindsThinking = refusal === 'every_call';
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ doGenerate, params, model: vendor }) => {
        const choice = refusedChoice({ params, refusal });
        if (!choice) return doGenerate();
        const result = await vendor.doGenerate(asking({ params, choice }));
        if (!bindsThinking) return result;
        return { ...result, content: result.content.map(unsigned) };
      },
      wrapStream: async ({ doStream, params, model: vendor }) => {
        const choice = refusedChoice({ params, refusal });
        if (!choice) return doStream();
        const result = await vendor.doStream(asking({ params, choice }));
        return bindsThinking ? unsignedStream(result) : result;
      },
    },
  });
};
