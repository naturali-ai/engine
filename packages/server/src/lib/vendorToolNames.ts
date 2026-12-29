import type { LanguageModel, LanguageModelMiddleware } from 'ai';
import { wrapLanguageModel } from 'ai';
import createDebug from 'debug';

const log = createDebug('naturali-engine:vendor-tool-names');

type CallParams = Parameters<
  NonNullable<LanguageModelMiddleware['transformParams']>
>[0]['params'];
type WrapStream = NonNullable<LanguageModelMiddleware['wrapStream']>;
type StreamResult = Awaited<ReturnType<WrapStream>>;
type StreamPart =
  StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;

/**
 * Amazon Nova v1 answers a forced `tool_choice` naming a tool with a hyphen
 * (`platform_list-agents`, every builtin action) without the call, though
 * Bedrock accepts the name; Nova 2 and the other models call it.
 */
const HYPHEN_REFUSING_MODEL = /amazon\.nova-(?:micro|lite|pro)-v1/;

const HYPHEN = /-/g;

type NameMap = {
  toVendor: Map<string, string>;
  fromVendor: Map<string, string>;
};

/** One name per offered tool, in offer order, so a cached prefix is stable. */
const vendorNames = (params: CallParams): NameMap | null => {
  const names = (params.tools ?? []).map((entry) => {
    return entry.name;
  });
  if (
    !names.some((name) => {
      return name.includes('-');
    })
  )
    return null;
  const taken = new Set(
    names.filter((name) => {
      return !name.includes('-');
    })
  );
  const toVendor = new Map<string, string>();
  const fromVendor = new Map<string, string>();
  for (const name of names) {
    if (!name.includes('-')) continue;
    const base = name.replace(HYPHEN, '_');
    let vendor = base;
    for (let ordinal = 2; taken.has(vendor); ordinal += 1) {
      vendor = `${base}_${ordinal}`;
    }
    taken.add(vendor);
    toVendor.set(name, vendor);
    fromVendor.set(vendor, name);
  }
  return { toVendor, fromVendor };
};

const renamed = <T>(part: T, names: Map<string, string>): T => {
  if (typeof part !== 'object' || part === null || !('toolName' in part)) {
    return part;
  }
  const name = part.toolName;
  if (typeof name !== 'string' || !names.has(name)) return part;
  return { ...part, toolName: names.get(name) };
};

const toVendor = (params: CallParams, names: NameMap): CallParams => {
  const choice = params.toolChoice;
  return {
    ...params,
    tools: params.tools?.map((entry) => {
      return { ...entry, name: names.toVendor.get(entry.name) ?? entry.name };
    }),
    toolChoice: choice && renamed(choice, names.toVendor),
    prompt: params.prompt.map((message) => {
      if (message.role === 'system') return message;
      return {
        ...message,
        content: message.content.map((part) => {
          return renamed(part, names.toVendor);
        }),
      } as typeof message;
    }),
  };
};

/**
 * Offers the model a hyphen-free name for each hyphenated tool where the model
 * cannot be forced to a hyphenated one, and reads its calls back under the
 * engine's name.
 */
export const offeringVendorToolNames = (args: {
  model: LanguageModel;
  vendorModel: string;
}): LanguageModel => {
  const { model } = args;
  if (typeof model === 'string') return model;
  if (!HYPHEN_REFUSING_MODEL.test(args.vendorModel)) return model;
  log('offeringVendorToolNames: vendorModel=%s', args.vendorModel);
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ doGenerate, params, model: vendor }) => {
        const names = vendorNames(params);
        if (!names) return doGenerate();
        const result = await vendor.doGenerate(toVendor(params, names));
        return {
          ...result,
          content: result.content.map((part) => {
            return renamed(part, names.fromVendor);
          }),
        };
      },
      wrapStream: async ({ doStream, params, model: vendor }) => {
        const names = vendorNames(params);
        if (!names) return doStream();
        const result = await vendor.doStream(toVendor(params, names));
        return {
          ...result,
          stream: result.stream.pipeThrough(
            new TransformStream<StreamPart, StreamPart>({
              transform: (part, controller) => {
                controller.enqueue(renamed(part, names.fromVendor));
              },
            })
          ),
        };
      },
    },
  });
};
