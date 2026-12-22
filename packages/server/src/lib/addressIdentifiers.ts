import { DomainError } from '../errors';
import type { ChannelDefinition } from './channelDefinition';
import { listChannelDefinitions } from './channelRegistry';

/** Whether `<kind>:<prefix>:<place>` is a place of one of its surfaces. */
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
    `No channel kind of this deployment writes the identifier '${identifier}'. An identifier is \`<kind>:<prefix>:<place>\`.`,
    { field: 'identifier' }
  );
};
