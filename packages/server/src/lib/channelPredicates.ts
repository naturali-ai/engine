import { DomainError } from '../errors';
import type { ChannelDefinition } from './channelDefinition';

/** What a route's `match` is read against for one message. */
export type RoutingFacts = {
  /** Whether the project already holds the message's address. */
  addressKnown: boolean;
  attributes: Record<string, unknown>;
  /** The `<provider>:<id>` identities of who wrote it, read once if asked. */
  senderIdentities: () => Promise<readonly string[]>;
};

export type ChannelPredicate = {
  name: string;
  /** What it reads: the conversation, or who sent the message. */
  reads: 'conversation' | 'sender';
  type: 'boolean' | 'string';
  /** What else a value of its type must satisfy. */
  accepts?: (value: unknown) => boolean;
  evaluate: (args: {
    value: unknown;
    facts: RoutingFacts;
  }) => boolean | Promise<boolean>;
};

/** The provider part of an identity, `<provider>:<id>`. */
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const senderIdentity = (args: {
  name: string;
  holds: boolean;
}): ChannelPredicate => {
  return {
    name: args.name,
    reads: 'sender',
    type: 'string',
    accepts: (value) => {
      return PROVIDER_RE.test(String(value));
    },
    evaluate: async ({ value, facts }) => {
      const held = (await facts.senderIdentities()).some((identity) => {
        return identity.startsWith(`${String(value)}:`);
      });
      return held === args.holds;
    },
  };
};

/** The predicates every kind has. */
const SHARED_PREDICATES: readonly ChannelPredicate[] = [
  {
    name: 'address_known',
    reads: 'conversation',
    type: 'boolean',
    evaluate: ({ value, facts }) => {
      return facts.addressKnown === value;
    },
  },
  senderIdentity({ name: 'sender_has_identity', holds: true }),
  senderIdentity({ name: 'sender_lacks_identity', holds: false }),
];

/** Every predicate a kind's routes match on. */
export const predicatesOf = (
  definition: ChannelDefinition
): readonly ChannelPredicate[] => {
  return [...SHARED_PREDICATES, ...definition.predicates];
};

const findPredicate = (args: {
  definition: ChannelDefinition;
  name: string;
}): ChannelPredicate | undefined => {
  return predicatesOf(args.definition).find((predicate) => {
    return predicate.name === args.name;
  });
};

const takes = (args: {
  predicate: ChannelPredicate;
  value: unknown;
}): boolean => {
  const { predicate, value } = args;
  return (
    typeof value === predicate.type &&
    value !== '' &&
    (predicate.accepts?.(value) ?? true)
  );
};

/** Refuses a `match` no message could satisfy as its writer meant it. */
export const assertMatch = (args: {
  definition: ChannelDefinition;
  match: Record<string, unknown>;
}): void => {
  for (const [name, value] of Object.entries(args.match)) {
    const predicate = findPredicate({ definition: args.definition, name });
    if (predicate && takes({ predicate, value })) continue;
    throw new DomainError(
      'UNKNOWN_PREDICATE',
      predicate
        ? `Predicate '${name}' does not take the value it was given; it is a ${predicate.type}.`
        : `Predicate '${name}' is not one a ${args.definition.kind} channel matches on.`,
      { predicate: name }
    );
  }
};

/** Whether every predicate of `match` holds. */
export const matchHolds = async (args: {
  definition: ChannelDefinition;
  match: Record<string, unknown>;
  facts: RoutingFacts;
}): Promise<boolean> => {
  for (const [name, value] of Object.entries(args.match)) {
    const predicate = findPredicate({ definition: args.definition, name });
    if (!predicate) return false;
    if (!(await predicate.evaluate({ value, facts: args.facts }))) return false;
  }
  return true;
};

/** Whether `name` reads who sent the message. */
export const readsSender = (args: {
  definition: ChannelDefinition;
  name: string;
}): boolean => {
  return findPredicate(args)?.reads === 'sender';
};
