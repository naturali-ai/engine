import { DomainError } from '../errors';
import type { ChannelDefinition, ChannelSurface } from './channelDefinition';
import { listChannelDefinitions } from './channelRegistry';

/** The kind's surfaces `<kind>:<prefix>:<place>` is a place of. */
export const surfacesOfIdentifier = (args: {
  definition: ChannelDefinition;
  identifier: string;
}): ChannelSurface[] => {
  return args.definition.surfaces.filter(({ place }) => {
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
    return (
      surfacesOfIdentifier({ definition: candidate, identifier }).length > 0
    );
  });
  if (definition) return definition;
  throw new DomainError(
    'VALIDATION_FAILED',
    `No channel kind of this deployment writes the identifier '${identifier}'. An identifier is \`<kind>:<prefix>:<place>\`.`,
    { field: 'identifier' }
  );
};
