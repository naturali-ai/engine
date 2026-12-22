import { DomainError } from '../errors';
import type { ChannelDefinition } from './channelDefinition';

/**
 * Every kind of channel this deployment connects: the one place that lists
 * them (`tests/harness/channelKinds.test.mjs`).
 */
const CHANNEL_DEFINITIONS: readonly ChannelDefinition[] = [];

const definitions = new Map<string, ChannelDefinition>();
for (const definition of CHANNEL_DEFINITIONS) {
  definitions.set(definition.kind, definition);
}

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

export const listChannelDefinitions = (): ChannelDefinition[] => {
  return [...definitions.values()];
};

/** The kind's definition; `400 UNKNOWN_CHANNEL_KIND` for one not connected here. */
export const channelDefinition = (kind: string): ChannelDefinition => {
  const definition = definitions.get(kind);
  if (definition) return definition;
  const kinds = [...definitions.keys()];
  throw new DomainError(
    'UNKNOWN_CHANNEL_KIND',
    `This deployment connects no channel of kind '${kind}'.`,
    { kind, kinds }
  );
};
