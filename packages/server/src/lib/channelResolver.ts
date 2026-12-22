import { db } from '../db';
import { type ActionFields, actionOf, type NoAction } from './channelActions';
import type { ChannelDefinition } from './channelDefinition';
import { matchHolds, type RoutingFacts } from './channelPredicates';
import { compareRoutes } from './channelSenderRoutes';

type ChannelRow = InstanceType<(typeof db)['Channel']>;
type AddressRow = InstanceType<(typeof db)['Address']>;

export type ResolvedAction = {
  source: 'address' | 'route' | 'default';
  /** The route that decided, `null` for the other two. */
  routeId: string | null;
  action: ActionFields | NoAction;
};

/**
 * The identities of the person an identifier names, by the actor their
 * address speaks as: none for a stranger. It creates nothing.
 */
export const identitiesOf = async (args: {
  projectId: number;
  identifier: string | null;
}): Promise<string[]> => {
  if (args.identifier === null) return [];
  const address = await db.Address.findOne({
    where: { projectId: args.projectId, identifier: args.identifier },
    attributes: ['actorId'],
  });
  if (!address?.actorId) return [];
  const identities = await db.ActorIdentity.findAll({
    where: { actorId: address.actorId },
    attributes: ['identity'],
  });
  return identities.map(({ identity }) => {
    return identity;
  });
};

/**
 * What answers a message: the address's own action, else the most specific
 * active route it matches, else the channel's default. It only reads, so a
 * message that starts nothing leaves nothing behind.
 */
export const resolveChannelAction = async (args: {
  definition: ChannelDefinition;
  channel: ChannelRow;
  surface: string;
  address: AddressRow | null;
  attributes: Record<string, unknown>;
  /** Who wrote it; in a shared conversation, not its address. */
  senderIdentifier: string | null;
}): Promise<ResolvedAction> => {
  const { address, channel, definition } = args;
  if (address?.action) {
    return { source: 'address', routeId: null, action: actionOf(address) };
  }

  let identities: Promise<string[]> | undefined;
  const facts: RoutingFacts = {
    addressKnown: address !== null,
    attributes: args.attributes,
    senderIdentities: () => {
      identities ??= identitiesOf({
        projectId: channel.projectId,
        identifier: args.senderIdentifier,
      });
      return identities;
    },
  };
  const routes = await db.ChannelRoute.findAll({
    where: { channelId: channel.id, status: 'active' },
  });
  for (const route of routes.sort(compareRoutes)) {
    if (route.surface !== null && route.surface !== args.surface) continue;
    if (await matchHolds({ definition, match: route.match, facts })) {
      return {
        source: 'route',
        routeId: route.publicId,
        action: actionOf(route),
      };
    }
  }
  return { source: 'default', routeId: null, action: actionOf(channel) };
};
