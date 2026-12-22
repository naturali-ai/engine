import { DomainError } from '../errors';
import type { ChannelDefinition, ChannelSurface } from './channelDefinition';
import { listChannelDefinitions } from './channelRegistry';

/** The identifier of the place a message happens in: `<kind>:<prefix>:<place>`. */
export const addressIdentifier = (args: {
  kind: string;
  surface: ChannelSurface;
  place: string;
}): string => {
  return `${args.kind}:${args.surface.place.prefix}:${args.place}`;
};

/**
 * The identifier of a person's own conversation, where they are the address;
 * `null` for a kind with no such surface.
 */
export const personIdentifier = (args: {
  definition: ChannelDefinition;
  authorId: string;
}): string | null => {
  const surface = args.definition.surfaces.find(({ audience }) => {
    return audience === 'one';
  });
  return surface
    ? addressIdentifier({
        kind: args.definition.kind,
        surface,
        place: args.authorId,
      })
    : null;
};

const names = (args: {
  definition: ChannelDefinition;
  identifier: string;
}): boolean => {
  return args.definition.surfaces.some(({ place }) => {
    const prefix = `${args.definition.kind}:${place.prefix}:`;
    return (
      args.identifier.startsWith(prefix) &&
      place.pattern.test(args.identifier.slice(prefix.length))
    );
  });
};

/** The kind whose messages carry `identifier`; `400` for one none ever would. */
export const definitionOfIdentifier = (
  identifier: string
): ChannelDefinition => {
  const definition = listChannelDefinitions().find((candidate) => {
    return names({ definition: candidate, identifier });
  });
  if (definition) return definition;
  throw new DomainError(
    'VALIDATION_FAILED',
    `No channel kind of this deployment writes the identifier '${identifier}'. It is \`<kind>:<prefix>:<place>\`; GET /channel-kinds lists each surface's prefix.`,
    { field: 'identifier' }
  );
};
