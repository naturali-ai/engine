import { describeConfigKeys } from './channelConfigKeys';
import { predicatesOf } from './channelPredicates';
import { listChannelDefinitions } from './channelRegistry';
import { pageOf } from './pagination';

/** Every kind this deployment connects, and what its routes and actions take. */
export const listChannelKinds = (args: { limit?: number; cursor?: string }) => {
  const items = listChannelDefinitions().map((definition) => {
    return {
      kind: definition.kind,
      title: definition.title,
      surfaces: definition.surfaces.map(({ name, title, audience, place }) => {
        return { name, title, audience, place_prefix: place.prefix };
      }),
      predicates: predicatesOf(definition).map(({ name, type, reads }) => {
        return { name, type, reads };
      }),
      config_keys: describeConfigKeys(definition),
    };
  });
  return pageOf({ ...args, items, filters: {} });
};
