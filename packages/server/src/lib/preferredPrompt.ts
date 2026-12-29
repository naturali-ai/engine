import type { LanguageModelMiddleware } from 'ai';
import { APICallError } from 'ai';
import createDebug from 'debug';

const log = createDebug('naturali-engine:model-input');

export type CallParams = Parameters<
  NonNullable<LanguageModelMiddleware['transformParams']>
>[0]['params'];
export type CallMessage = CallParams['prompt'][number];

/** The prompt to send, and the one every model accepts when it is refused. */
export type PreferredPrompt = {
  prompt: CallMessage[];
  providerOptions?: CallParams['providerOptions'];
  /** `null` when `prompt` is itself the one every model accepts. */
  otherwise: CallMessage[] | null;
};

// Any `400`: vendors word a refused preference each their own way, so a missed
// wording would fail the turn, while an unrelated `400`, answered before any
// output, costs one more refused call.
const isRefusal = (error: unknown): boolean => {
  return APICallError.isInstance(error) && error.statusCode === 400;
};

/**
 * Sends the preferred prompt and, on a `400`, which a vendor answers before any
 * output, the one every model accepts: no turn fails for the preference.
 */
export const preferringPrompt = (args: {
  name: string;
  prefer: (params: CallParams) => PreferredPrompt | null;
}): LanguageModelMiddleware => {
  const send = async <T>(
    params: CallParams,
    call: (params: CallParams) => PromiseLike<T>
  ): Promise<T> => {
    const preferred = args.prefer(params);
    if (preferred === null) return call(params);
    const { prompt, otherwise } = preferred;
    const providerOptions = preferred.providerOptions ?? params.providerOptions;
    try {
      return await call({ ...params, prompt, providerOptions });
    } catch (error) {
      if (otherwise === null || !isRefusal(error)) throw error;
      log('preferringPrompt: %s refused, resending', args.name);
      return call({ ...params, prompt: otherwise });
    }
  };
  return {
    wrapGenerate: ({ params, model }) => {
      return send(params, (sent) => {
        return model.doGenerate(sent);
      });
    },
    wrapStream: ({ params, model }) => {
      return send(params, (sent) => {
        return model.doStream(sent);
      });
    },
  };
};
