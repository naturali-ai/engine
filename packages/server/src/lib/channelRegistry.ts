import { DomainError } from '../errors';
import type { ChannelDefinition } from './channelDefinition';
import { discordChannel } from './discordChannel';
import { whatsappChannel } from './whatsappChannel';
import { xChannel } from './xChannel';

/**
 * Every kind of channel the server has: the one place that lists them
 * (`tests/harness/channelKinds.test.mjs`).
 */
const CHANNEL_DEFINITIONS: readonly ChannelDefinition[] = [
  discordChannel,
  whatsappChannel,
  xChannel,
];

const definitions = new Map<string, ChannelDefinition>(
  CHANNEL_DEFINITIONS.map((definition) => {
    return [definition.kind, definition];
  })
);

/** Adds a kind and returns what removes it. */
export const registerChannelKind = (
  definition: ChannelDefinition
): (() => void) => {
  if (definitions.has(definition.kind)) {
    throw new Error(`channel kind '${definition.kind}' is already registered`);
  }
  definitions.set(definition.kind, definition);
  return () => {
    definitions.delete(definition.kind);
  };
};

/** The kinds built in, connected by this deployment or not. */
export const builtInChannelKinds = (): string[] => {
  return CHANNEL_DEFINITIONS.map(({ kind }) => {
    return kind;
  });
};

/** The kinds this deployment connects. */
export const listChannelDefinitions = (): ChannelDefinition[] => {
  return [...definitions.values()].filter((definition) => {
    return definition.isAvailable?.() ?? true;
  });
};

const unknownKind = (kind: string): DomainError => {
  const kinds = listChannelDefinitions().map((definition) => {
    return definition.kind;
  });
  return new DomainError(
    'UNKNOWN_CHANNEL_KIND',
    `This deployment connects no channel of kind '${kind}'.`,
    { kind, kinds }
  );
};

/** The kind's definition; `400 UNKNOWN_CHANNEL_KIND` for one not connected here. */
export const channelDefinition = (kind: string): ChannelDefinition => {
  const definition = listChannelDefinitions().find((candidate) => {
    return candidate.kind === kind;
  });
  if (definition) return definition;
  throw unknownKind(kind);
};

/**
 * The definition a stored channel is read by, so one connected before its kind
 * became unavailable is still read, disabled and deleted.
 */
export const storedChannelDefinition = (kind: string): ChannelDefinition => {
  const definition = definitions.get(kind);
  if (definition) return definition;
  throw unknownKind(kind);
};
