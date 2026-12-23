import { PUBLIC_ID_PREFIXES } from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { ActionBody } from './channelActions';
import type {
  ChannelConnectionFields,
  ChannelDefinition,
} from './channelDefinition';
import {
  assertGivenId,
  type ImportedAddress,
  type ImportedConversation,
  prepareConversations,
} from './channelImportConversations';
import { writeConversations } from './channelImportRows';
import { writeRouting } from './channelRecords';
import { channelDefinition } from './channelRegistry';
import { routeColumns, type RouteFields } from './channelRoutes';
import {
  type ChannelDefaultBody,
  connectionColumns,
  defaultColumns,
  getChannel,
  type MappedChannel,
  throwOnConnected,
} from './channels';
import { connectionFingerprint, storedState } from './channelSocketSession';
import type { Transaction } from './dbTransaction';
import { getProjectOrThrow } from './projects';
import { stableDigest } from './stableDigest';
import type { Writer } from './writerRule';

/**
 * Writes a channel another system connected, under the ids it has there. It
 * calls no provider and starts no turn: the account, its registration and the
 * sessions exist already.
 */

const log = createDebug('naturali-engine:channelImport');

export type ImportedRoute = { route: RouteFields; action: ActionBody };

export type ChannelImport = {
  id: string;
  /** The project's public id. */
  projectId: string;
  kind: string;
  connection: ChannelConnectionFields;
  /** Where the socket session the other system held goes on from. */
  resumeState: Record<string, unknown> | null;
  default: ChannelDefaultBody;
  maxContextMessages: number | null;
  sessionInactivityTtlSeconds: number | null;
  routes: ImportedRoute[];
  addresses: ImportedAddress[];
  conversations: ImportedConversation[];
  writer: Writer;
};

export type ChannelImportResult = {
  channel: MappedChannel;
  channel_routes: number;
  addresses: number;
  conversations: number;
};

const assertTransport = (args: {
  definition: ChannelDefinition;
  transport: string;
}): void => {
  const transports = args.definition.transports.map(({ type }) => {
    return type;
  });
  if (
    transports.some((type) => {
      return type === args.transport;
    })
  )
    return;
  throw new DomainError(
    'VALIDATION_FAILED',
    `A ${args.definition.kind} channel receives by ${transports.join(' or ')}, not by '${args.transport}'.`,
    { field: 'connection.transport' }
  );
};

/** What tells a channel's routes apart: they carry no id of their own here. */
const routeKey = (route: Pick<RouteFields, 'surface' | 'match'>): string => {
  return stableDigest({ surface: route.surface, match: route.match });
};

type PreparedRoute = Awaited<ReturnType<typeof routeColumns>>;

const prepareRoutes = async (args: {
  channel: { kind: string; projectId: number };
  routes: ImportedRoute[];
  writer: Writer;
}): Promise<PreparedRoute[]> => {
  const prepared = new Map<string, PreparedRoute>();
  for (const [index, imported] of args.routes.entries()) {
    const key = routeKey(imported.route);
    if (prepared.has(key)) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `\`routes[${index}]\` repeats the \`surface\` and \`match\` of another route.`,
        { field: `routes[${index}]` }
      );
    }
    prepared.set(key, await routeColumns({ ...args, ...imported }));
  }
  return [...prepared.values()];
};

/**
 * The routes as imported, in place of the ones stored. One with the same
 * `surface` and `match` keeps its id, and the order sent is their age, which
 * decides between routes that tie.
 */
const replaceRoutes = async (args: {
  channelDbId: number;
  projectId: number;
  routes: PreparedRoute[];
  transaction: Transaction;
}): Promise<void> => {
  const { channelDbId: channelId, projectId, transaction } = args;
  const stored = await db.ChannelRoute.findAll({
    where: { channelId },
    transaction,
  });
  const ids = new Map(
    stored.map((route) => {
      return [routeKey(route), route.publicId];
    })
  );
  await db.ChannelRoute.destroy({ where: { channelId }, transaction });
  const now = Date.now();
  for (const [index, route] of args.routes.entries()) {
    await db.ChannelRoute.create(
      {
        ...route,
        channelId,
        projectId,
        publicId: ids.get(routeKey(route)),
        createdAt: new Date(now + index),
      },
      { transaction }
    );
  }
};

/** Refuses an id that names something else, or a channel already at work. */
const assertImportable = async (args: {
  stored: InstanceType<(typeof db)['Channel']>;
  projectId: number;
  kind: string;
  transaction: Transaction;
}): Promise<void> => {
  const { stored, transaction } = args;
  const id = stored.publicId;
  if (stored.projectId !== args.projectId || stored.kind !== args.kind) {
    throw new DomainError(
      'CHANNEL_IMPORT_CONFLICT',
      `Channel '${id}' exists in another project or is of another kind.`,
      { channel_id: id }
    );
  }
  const where = { channelId: stored.id };
  const atWork =
    stored.active ||
    (await db.ChannelInbound.count({ where, transaction })) > 0 ||
    (await db.ChannelDelivery.count({ where, transaction })) > 0;
  if (!atWork) return;
  throw new DomainError(
    'CHANNEL_IMPORT_CONFLICT',
    `Channel '${id}' is active or has messages of its own, which an import would take back to an earlier state.`,
    { channel_id: id }
  );
};

/** The channel's row, written inactive; its database id. */
const writeChannel = async (args: {
  id: string;
  projectId: number;
  kind: string;
  columns: object;
  transaction: Transaction;
}): Promise<number> => {
  const { id, projectId, kind, transaction } = args;
  const stored = await db.Channel.findOne({
    where: { publicId: id },
    transaction,
    lock: true,
  });
  if (stored) await assertImportable({ ...args, stored });
  try {
    const row = stored
      ? await stored.update({ ...args.columns, active: false }, { transaction })
      : await db.Channel.create(
          { ...args.columns, publicId: id, projectId, kind, active: false },
          { transaction }
        );
    return row.id as number;
  } catch (error) {
    return throwOnConnected({ error, kind });
  }
};

/** Where the channel's socket resumes, in place of what was stored. */
const writeResumeState = async (args: {
  channelDbId: number;
  connection: ChannelConnectionFields;
  resumeState: Record<string, unknown> | null;
  transaction: Transaction;
}): Promise<void> => {
  const { channelDbId: channelId, connection, transaction } = args;
  const { config, credentials } = connection;
  const resumeState =
    args.resumeState &&
    storedState({
      fingerprint: connectionFingerprint({ config, credentials }),
      state: args.resumeState,
    });
  await db.ChannelConnection.destroy({ where: { channelId }, transaction });
  if (!resumeState) return;
  await db.ChannelConnection.create(
    { channelId, resumeState },
    { transaction }
  );
};

/** All of the import is stored or none of it; sent again, it leaves the same. */
export const importChannel = async (
  args: ChannelImport
): Promise<ChannelImportResult> => {
  const { id, kind, writer } = args;
  log('importChannel: id=%s kind=%s', id, kind);
  assertGivenId({
    field: 'channel_id',
    prefix: PUBLIC_ID_PREFIXES.channel,
    id,
  });
  const definition = channelDefinition(kind);
  assertTransport({ definition, transport: args.connection.transport });
  const project = await getProjectOrThrow(args.projectId);
  const projectId = project.id as number;

  const columns = {
    ...(await defaultColumns({
      definition,
      projectId,
      body: args.default,
      writer,
    })),
    ...connectionColumns(args.connection),
    maxContextMessages: args.maxContextMessages,
    sessionInactivityTtlSeconds: args.sessionInactivityTtlSeconds,
  };
  const routes = await prepareRoutes({
    channel: { kind, projectId },
    routes: args.routes,
    writer,
  });
  const prepared = await prepareConversations({
    ...args,
    definition,
    projectId,
  });

  await db.sequelize.transaction(async (transaction: Transaction) => {
    const channelDbId = await writeChannel({
      id,
      projectId,
      kind,
      columns,
      transaction,
    });
    await writeResumeState({
      channelDbId,
      connection: args.connection,
      resumeState: args.resumeState,
      transaction,
    });
    await writeRouting({
      channelDbId,
      transaction,
      write: (joined) => {
        return replaceRoutes({
          channelDbId,
          projectId,
          routes,
          transaction: joined,
        });
      },
    });
    await writeConversations({
      channel: { dbId: channelDbId, publicId: id, projectId },
      ...prepared,
      transaction,
    });
  });
  return {
    channel: await getChannel({ id }),
    channel_routes: routes.length,
    addresses: args.addresses.length,
    conversations: args.conversations.length,
  };
};
