import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import {
  actionAgentInclude,
  type ActionBody,
  actionColumns,
  type ActionFields,
  actionOf,
  type ChannelWarning,
  mergeAction,
  type NoAction,
  parseAction,
} from './channelActions';
import type { ChannelDefinition } from './channelDefinition';
import { assertMatch } from './channelPredicates';
import {
  channelIncludes,
  channelRecords,
  type ChannelRow,
  definitionOf,
  routingWarnings,
  writeRouting,
} from './channelRecords';
import type { Transaction } from './dbTransaction';
import { type Page, paginatedList } from './pagination';
import { registerResourceFieldMap } from './policyCompiler';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import { stableDigest } from './stableDigest';
import { assertWriterHolds, startsOfRow, type Writer } from './writerRule';

const log = createDebug('naturali-engine:channelRoutes');

registerResourceFieldMap({
  resourceType: 'channel_route',
  parentType: 'channel',
  publicIdColumn: { column: 'publicId' },
  parentIdColumn: { column: 'publicId', alias: 'channel' },
});

type RouteRow = InstanceType<(typeof db)['ChannelRoute']> & {
  project?: InstanceType<(typeof db)['Project']>;
  channel?: ChannelRow;
};

const routeIncludes = () => {
  return [
    { model: db.Project, as: 'project' },
    actionAgentInclude(),
    { model: db.Channel, as: 'channel', include: channelIncludes() },
  ];
};

export const channelRouteRecords = makeResourceAccessor<RouteRow>({
  model: () => {
    return db.ChannelRoute;
  },
  includes: routeIncludes,
  label: 'Channel route',
});

export type RouteFields = {
  surface: string | null;
  match: Record<string, unknown>;
  priority: number;
  active: boolean;
};

export type MappedChannelRoute = RouteFields &
  (ActionFields | NoAction) & {
    id: string;
    srn: string;
    project_id: string;
    channel_id: string;
    warnings: ChannelWarning[];
    created_at: Date;
    updated_at: Date;
  };

const channelOf = (row: RouteRow): ChannelRow => {
  if (!row.channel) {
    throw new Error(
      `channel route ${row.publicId} was read without its channel`
    );
  }
  return row.channel;
};

const mapChannelRoute = (row: RouteRow): MappedChannelRoute => {
  const channel = channelOf(row);
  return {
    id: row.publicId,
    srn: rowSrn({
      type: 'channel_route',
      row,
      parent: { type: 'channel', row: channel },
    }),
    project_id: row.project?.publicId ?? '',
    channel_id: channel.publicId,
    surface: row.surface,
    match: row.match,
    priority: row.priority,
    active: row.active,
    ...actionOf(row),
    warnings: routingWarnings({
      channel,
      agent: row.agent,
      surface: row.surface,
    }),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

const assertSurface = (args: {
  definition: ChannelDefinition;
  surface: string | null;
}): void => {
  const surfaces = args.definition.surfaces.map(({ name }) => {
    return name;
  });
  if (args.surface === null || surfaces.includes(args.surface)) return;
  throw new DomainError(
    'UNKNOWN_SURFACE',
    `A ${args.definition.kind} channel has no surface '${args.surface}'.`,
    { surface: args.surface, surfaces }
  );
};

/** One active route per surface and `match`: a second would never decide. */
const assertUnclaimed = async (args: {
  channelDbId: number;
  route: RouteFields;
  excludingPublicId?: string;
  transaction: Transaction;
}): Promise<void> => {
  if (!args.route.active) return;
  const digest = stableDigest(args.route.match);
  const routes = await db.ChannelRoute.findAll({
    where: {
      channelId: args.channelDbId,
      surface: args.route.surface,
      active: true,
    },
    transaction: args.transaction,
  });
  const claiming = routes.find((route) => {
    return (
      route.publicId !== args.excludingPublicId &&
      stableDigest(route.match) === digest
    );
  });
  if (!claiming) return;
  throw new DomainError(
    'ROUTE_CONFLICT',
    `Route '${claiming.publicId}' already answers this surface and match.`,
    { channel_route_id: claiming.publicId }
  );
};

/** The columns of a route as the write leaves it, its writer held to its agent. */
const routeColumns = async (args: {
  channel: Pick<ChannelRow, 'kind' | 'projectId'>;
  route: RouteFields;
  action: ActionBody;
  writer: Writer;
}) => {
  const definition = definitionOf(args.channel);
  assertSurface({ definition, surface: args.route.surface });
  assertMatch({ definition, match: args.route.match });
  const { projectId } = args.channel;
  const columns = await actionColumns({
    projectId,
    action: parseAction({ definition, body: args.action }),
  });
  await assertWriterHolds({
    carrier: 'channels',
    writer: args.writer,
    projectId,
    carried: { actions: await startsOfRow(columns) },
  });
  return { ...args.route, ...columns };
};

export const createChannelRoute = async (args: {
  channelId: string;
  route: Partial<RouteFields>;
  action: ActionBody;
  writer: Writer;
}): Promise<MappedChannelRoute> => {
  log('createChannelRoute: channel=%s', args.channelId);
  const channel = await channelRecords.getByPublicId({ id: args.channelId });
  const channelDbId = channel.id as number;
  const route: RouteFields = {
    surface: args.route.surface ?? null,
    match: args.route.match ?? {},
    priority: args.route.priority ?? 0,
    active: args.route.active ?? true,
  };
  const columns = await routeColumns({ ...args, channel, route });
  const created = await writeRouting({
    channelDbId,
    write: async (transaction) => {
      await assertUnclaimed({ channelDbId, route, transaction });
      return db.ChannelRoute.create(
        { ...columns, channelId: channelDbId, projectId: channel.projectId },
        { transaction }
      );
    },
  });
  return mapChannelRoute(await channelRouteRecords.reload(created));
};

export const listChannelRoutes = (args: {
  projectIds: ProjectScope;
  channelDbId?: number;
  policyWhere?: Record<string, unknown>;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedChannelRoute>> => {
  const { channelDbId, projectIds } = args;
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds, channelDbId },
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(channelDbId !== undefined && { channelId: channelDbId }),
      ...args.policyWhere,
    },
    order: [['createdAt', 'DESC']],
    model: db.ChannelRoute,
    query: ({ where, limit, order }) => {
      return db.ChannelRoute.findAll({
        where,
        include: routeIncludes(),
        order,
        limit,
      });
    },
    map: mapChannelRoute,
  });
};

export const getChannelRoute = async (args: {
  id: string;
}): Promise<MappedChannelRoute> => {
  return mapChannelRoute(await channelRouteRecords.getByPublicId(args));
};

export const updateChannelRoute = async (args: {
  id: string;
  route: Partial<RouteFields>;
  action: Partial<ActionFields>;
  writer: Writer;
}): Promise<MappedChannelRoute> => {
  log('updateChannelRoute: id=%s', args.id);
  const row = await channelRouteRecords.getByPublicId({ id: args.id });
  const channel = channelOf(row);
  const channelDbId = channel.id as number;
  const { surface = row.surface, match = row.match } = args.route;
  const { priority = row.priority, active = row.active } = args.route;
  const route = { surface, match, priority, active };
  const action = mergeAction({ stored: actionOf(row), body: args.action });
  if (action === null) {
    throw new DomainError(
      'VALIDATION_FAILED',
      '`action` is null, and a route always has one.',
      { field: 'action' }
    );
  }
  const columns = await routeColumns({ ...args, channel, route, action });
  await writeRouting({
    channelDbId,
    write: async (transaction) => {
      await assertUnclaimed({
        channelDbId,
        route,
        excludingPublicId: row.publicId,
        transaction,
      });
      await row.update(columns, { transaction });
    },
  });
  return mapChannelRoute(await channelRouteRecords.reload(row));
};

export const deleteChannelRoute = async (args: {
  id: string;
}): Promise<void> => {
  log('deleteChannelRoute: id=%s', args.id);
  const row = await channelRouteRecords.getByPublicId(args);
  await writeRouting({
    channelDbId: row.channelId,
    write: (transaction) => {
      return row.destroy({ transaction });
    },
  });
};
