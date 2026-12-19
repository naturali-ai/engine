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

/**
 * The messages a model call is built from a stored, finished turn:
 * `vendorOptions` back in place, except on a message that carried reasoning.
 * A vendor binds reasoning, and the item ids paired with it, to the prompt it
 * was issued under, which an agent edit changes; no vendor needs a finished
 * turn's reasoning, so that message replays as its content alone. A tool call
 * with no result is dropped ({@link isUnansweredCall}).
 */
export const replayStoredTurn = (args: {
  messages: readonly unknown[];
  vendorOptions: VendorOptions;
}): unknown[] => {
  const answered = answeredToolCallIds(args.messages);
  return args.messages.flatMap((raw, message) => {
    if (
      isRecord(raw) &&
      Array.isArray(raw.content) &&
      raw.content.some(isReasoningPart)
    ) {
      const content = raw.content.filter((part: unknown) => {
        return !isReasoningPart(part);
      });
      return content.length === 0
        ? []
        : withoutUnansweredCalls({ ...raw, content }, answered);
    }
    const own = args.vendorOptions.filter((entry) => {
      return entry.message === message;
    });
    // Joined before filtering: a vendor option names its part by index.
    return withoutUnansweredCalls(
      own.length === 0 ? raw : joinMessage({ raw, own }),
      answered
    );
  });
};
