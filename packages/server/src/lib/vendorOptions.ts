/**
 * Vendor options: the `providerOptions` the AI SDK puts on a message and on
 * each of its content parts. A replay needs them (a reasoning signature, an
 * item id, encrypted reasoning, a cache point), and their keys name the vendor,
 * so a stored message keeps them beside it and they are rejoined only where a
 * model call is built. Every other key, tool input included, is untouched.
 */

/** One lifted `providerOptions`: on message `message`, or on its part `part`. */
export type VendorOption = {
  message: number;
  part?: number;
  options: Record<string, unknown>;
};

export type VendorOptions = VendorOption[];

declare const publicShape: unique symbol;

/**
 * Messages with no `providerOptions`: the only shape a stored or served
 * message takes. {@link splitVendorOptions} is its one producer.
 */
export type PublicMessages = unknown[] & { readonly [publicShape]: true };

/**
 * The `providerOptions` key the engine keeps its own notes under. A vendor
 * reads only its own key; nothing under this one changes what is sent.
 */
export const ENGINE_OPTIONS = 'naturali_engine';

/** What the engine notes on a message or part, for the call that sends it. */
export type EngineNote = {
  /** The digest of what a model read before it wrote this reasoning. */
  issued_under?: string;
  /** Reasoning of a finished turn, rather than of the turn being taken. */
  finished?: boolean;
};

type Lifted = { value: unknown; options?: Record<string, unknown> };

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const lift = (value: unknown): Lifted => {
  if (!isRecord(value) || !('providerOptions' in value)) return { value };
  const { providerOptions, ...rest } = value;
  return isRecord(providerOptions)
    ? { value: rest, options: providerOptions }
    : { value: rest };
};

export const readEngineNote = (
  providerOptions: Record<string, unknown> | undefined
): EngineNote => {
  const note = providerOptions?.[ENGINE_OPTIONS];
  return isRecord(note) ? note : {};
};

/** Reasoning of the turn being taken, which no finished turn's note marks. */
export const isTurnReasoning = (part: {
  type: string;
  providerOptions?: Record<string, unknown>;
}): boolean => {
  return (
    part.type === 'reasoning' &&
    readEngineNote(part.providerOptions).finished !== true
  );
};

export const splitVendorOptions = (args: {
  messages: readonly unknown[];
}): { messages: PublicMessages; vendorOptions: VendorOptions } => {
  const vendorOptions: VendorOptions = [];
  const messages = args.messages.map((raw, message) => {
    const lifted = lift(raw);
    if (lifted.options)
      vendorOptions.push({ message, options: lifted.options });
    if (!isRecord(lifted.value) || !Array.isArray(lifted.value.content)) {
      return lifted.value;
    }
    const content = lifted.value.content.map((rawPart: unknown, part) => {
      const liftedPart = lift(rawPart);
      if (liftedPart.options) {
        vendorOptions.push({ message, part, options: liftedPart.options });
      }
      return liftedPart.value;
    });
    return { ...lifted.value, content };
  }) as PublicMessages;
  return { messages, vendorOptions };
};

const isVendorOption = (value: unknown): value is VendorOption => {
  return (
    isRecord(value) &&
    typeof value.message === 'number' &&
    (value.part === undefined || typeof value.part === 'number') &&
    isRecord(value.options)
  );
};

/** A stored `vendor_options` value; anything else rejoins nothing. */
export const readVendorOptions = (value: unknown): VendorOptions => {
  return Array.isArray(value) ? value.filter(isVendorOption) : [];
};

const withOptions = (
  value: unknown,
  options: Record<string, unknown> | undefined
): unknown => {
  if (!options || !isRecord(value)) return value;
  return { ...value, providerOptions: options };
};

const isReasoningPart = (part: unknown): boolean => {
  return (
    isRecord(part) &&
    typeof part.type === 'string' &&
    part.type.startsWith('reasoning')
  );
};

const joinMessage = (args: { raw: unknown; own: VendorOptions }): unknown => {
  const onMessage = args.own.find((entry) => {
    return entry.part === undefined;
  });
  const joined = withOptions(args.raw, onMessage?.options);
  if (!isRecord(joined) || !Array.isArray(joined.content)) return joined;
  const content = joined.content.map((rawPart: unknown, part) => {
    const onPart = args.own.find((entry) => {
      return entry.part === part;
    });
    return withOptions(rawPart, onPart?.options);
  });
  return { ...joined, content };
};

/** The ids of the tool calls a turn's messages answer. */
const answeredToolCallIds = (messages: readonly unknown[]): Set<string> => {
  const ids = new Set<string>();
  for (const raw of messages) {
    if (!isRecord(raw) || !Array.isArray(raw.content)) continue;
    for (const part of raw.content) {
      if (
        isRecord(part) &&
        part.type === 'tool-result' &&
        typeof part.toolCallId === 'string'
      ) {
        ids.add(part.toolCallId);
      }
    }
  }
  return ids;
};

/**
 * A tool call the turn never answered: the provider stopped mid call
 * (`content-filter`, `length`), so it never ran. Every vendor refuses a prompt
 * holding a call without its result.
 */
const isUnansweredCall = (part: unknown, answered: Set<string>): boolean => {
  return (
    isRecord(part) &&
    part.type === 'tool-call' &&
    !(typeof part.toolCallId === 'string' && answered.has(part.toolCallId))
  );
};

const withoutUnansweredCalls = (
  raw: unknown,
  answered: Set<string>
): unknown[] => {
  if (!isRecord(raw) || !Array.isArray(raw.content)) return [raw];
  if (
    !raw.content.some((part: unknown) => {
      return isUnansweredCall(part, answered);
    })
  ) {
    return [raw];
  }
  const content = raw.content.filter((part: unknown) => {
    return !isUnansweredCall(part, answered);
  });
  return content.length === 0 ? [] : [{ ...raw, content }];
};

const isIssued = (part: unknown, options: unknown): boolean => {
  if (!isReasoningPart(part)) return true;
  return (
    isRecord(options) && readEngineNote(options).issued_under !== undefined
  );
};

/** The message as content alone: no reasoning, and nothing paired with it. */
const withoutReasoning = (
  raw: Record<string, unknown> & { content: unknown[] }
): unknown[] => {
  const content = raw.content.filter((part) => {
    return !isReasoningPart(part);
  });
  return content.length === 0 ? [] : [{ ...raw, content }];
};

const asFinished = (part: unknown): unknown => {
  if (!isReasoningPart(part) || !isRecord(part)) return part;
  const options = isRecord(part.providerOptions) ? part.providerOptions : {};
  return {
    ...part,
    providerOptions: {
      ...options,
      [ENGINE_OPTIONS]: { ...readEngineNote(options), finished: true },
    },
  };
};

/**
 * `offered` leaves a finished turn's reasoning to the model call, which decides
 * (`boundReasoning.ts`); `omitted` is for a reader that calls no model.
 */
export type FinishedReasoning = 'offered' | 'omitted';

/**
 * A stored, finished turn as model input, `vendorOptions` back in place. A
 * message whose reasoning is not offered, or names no prompt it was issued
 * under, is its content alone; {@link isUnansweredCall} calls are dropped.
 */
export const replayStoredTurn = (args: {
  messages: readonly unknown[];
  vendorOptions: VendorOptions;
  reasoning: FinishedReasoning;
}): unknown[] => {
  const answered = answeredToolCallIds(args.messages);
  return args.messages.flatMap((raw, message) => {
    const own = args.vendorOptions.filter((entry) => {
      return entry.message === message;
    });
    if (
      isRecord(raw) &&
      Array.isArray(raw.content) &&
      raw.content.some(isReasoningPart)
    ) {
      const content: unknown[] = raw.content;
      const offered =
        args.reasoning === 'offered' &&
        content.every((part, index) => {
          return isIssued(
            part,
            own.find((entry) => {
              return entry.part === index;
            })?.options
          );
        });
      if (!offered) {
        return withoutReasoning({ ...raw, content }).flatMap((plain) => {
          return withoutUnansweredCalls(plain, answered);
        });
      }
      const joined = joinMessage({ raw, own });
      return withoutUnansweredCalls(
        isRecord(joined) && Array.isArray(joined.content)
          ? { ...joined, content: joined.content.map(asFinished) }
          : joined,
        answered
      );
    }
    // Joined before filtering: a vendor option names its part by index.
    return withoutUnansweredCalls(
      own.length === 0 ? raw : joinMessage({ raw, own }),
      answered
    );
  });
};
