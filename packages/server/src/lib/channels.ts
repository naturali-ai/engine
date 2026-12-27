import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { deleteActor } from './actorDeletion';
import { projectSubject } from './callSubject';
import {
  type ActionBody,
  actionColumns,
  type ActionFields,
  actionOf,
  type ChannelWarning,
  type NoAction,
  parseAction,
} from './channelActions';
import { describeConfigKeys } from './channelConfigKeys';
import type {
  ChannelConnectionFields,
  ChannelDefinition,
} from './channelDefinition';
import { eraseChannelConversations } from './channelErasure';
import { predicatesOf } from './channelPredicates';
import {
  channelIncludes,
  channelRecords,
  type ChannelRow,
  connectedChannel,
  definitionOf,
  routingWarnings,
  writeRouting,
} from './channelRecords';
import { channelDefinition, listChannelDefinitions } from './channelRegistry';
import type { Transaction } from './dbTransaction';
import { loggableError } from './loggableError';
import { type Page, pageOf, paginatedList } from './pagination';
import { registerResourceFieldMap } from './policyCompiler';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { writeWithinRecordQuotas } from './quotaRecordCount';
import { encryptValue } from './secrets';
import { rowSrn } from './srnNames';
import type { StoredError } from './storedError';
import type { SystemTags } from './tags';
import { isUniqueViolationOf } from './uniqueViolation';
import { assertWriterHolds, startsOfRow, type Writer } from './writerRule';

const log = createDebug('naturali-engine:channels');

registerResourceFieldMap({
  resourceType: 'channel',
  publicIdColumn: { column: 'publicId' },
});

/** What a channel answers when nothing more specific decides. */
export type ChannelDefaultBody = ActionBody & { on_error_text?: string | null };

type ChannelSettings = {
  maxContextMessages?: number | null;
  sessionInactivityTtlSeconds?: number | null;
  active?: boolean;
};

export type MappedChannel = {
  id: string;
  srn: string;
  project_id: string;
  kind: string;
  active: boolean;
  config: Record<string, unknown>;
  has_credential: boolean;
  credentials_expire_at: Date | null;
  connection_error: StoredError | null;
  default: (ActionFields | NoAction) & { on_error_text: string | null };
  max_context_messages: number | null;
  session_inactivity_ttl_seconds: number | null;
  system_tags: SystemTags;
  warnings: ChannelWarning[];
  created_at: Date;
  updated_at: Date;
};

const mapChannel = (row: ChannelRow): MappedChannel => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'channel', row }),
    project_id: row.project?.publicId ?? '',
    kind: row.kind,
    active: row.active,
    config: definitionOf(row).connection.toWire(row.config),
    has_credential: row.encryptedCredentials !== null,
    credentials_expire_at: row.credentialsExpireAt,
    connection_error: row.connection?.rejection ?? null,
    default: { ...actionOf(row), on_error_text: row.onErrorText },
    max_context_messages: row.maxContextMessages,
    session_inactivity_ttl_seconds: row.sessionInactivityTtlSeconds,
    system_tags: row.systemTags,
    warnings: routingWarnings({
      channel: row,
      agent: row.agent,
      surface: null,
    }),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

const connectionColumns = (fields: ChannelConnectionFields) => {
  const hasCredentials = Object.keys(fields.credentials).length > 0;
  return {
    routingKey: fields.routingKey,
    transport: fields.transport,
    config: fields.config,
    encryptedCredentials: hasCredentials
      ? encryptValue(JSON.stringify(fields.credentials))
      : null,
    credentialsExpireAt: fields.credentialsExpireAt,
  };
};

const defaultColumns = async (args: {
  definition: ChannelDefinition;
  projectId: number;
  body: ChannelDefaultBody;
  writer: Writer;
}) => {
  const { on_error_text: onErrorText = null, ...body } = args.body;
  const columns = await actionColumns({
    projectId: args.projectId,
    action: parseAction({ definition: args.definition, body }),
  });
  await assertWriterHolds({
    carrier: 'channels',
    writer: args.writer,
    projectId: args.projectId,
    carried: { actions: await startsOfRow(columns) },
  });
  return { ...columns, onErrorText };
};

const alreadyConnected = (kind: string): DomainError => {
  return new DomainError(
    'CHANNEL_ALREADY_CONNECTED',
    `A channel is already connected to this ${kind} account.`
  );
};

const throwOnConnected = (args: { error: unknown; kind: string }): never => {
  if (
    isUniqueViolationOf({
      error: args.error,
      index: 'channels_kind_routing_key_unique',
    })
  ) {
    throw alreadyConnected(args.kind);
  }
  throw args.error;
};

/** The settings a write sends; one it omits stays as it is. */
const settingsColumns = (args: ChannelSettings): ChannelSettings => {
  const { maxContextMessages, sessionInactivityTtlSeconds, active } = args;
  return {
    ...(maxContextMessages !== undefined && { maxContextMessages }),
    ...(sessionInactivityTtlSeconds !== undefined && {
      sessionInactivityTtlSeconds,
    }),
    ...(active !== undefined && { active }),
  };
};

/** A provider that refuses never keeps the project's channel from going. */
const teardownQuietly = async (row: ChannelRow): Promise<void> => {
  try {
    await definitionOf(row).connection.teardown({
      channel: connectedChannel(row),
    });
  } catch (error) {
    log('teardown: id=%s error=%o', row.publicId, loggableError(error));
  }
};

export const createChannel = async (
  args: ChannelSettings & {
    projectId: number;
    kind: string;
    config?: Record<string, unknown>;
    credentials?: Record<string, unknown>;
    default: ChannelDefaultBody;
    writer: Writer;
  }
): Promise<MappedChannel> => {
  log('createChannel: projectId=%d kind=%s', args.projectId, args.kind);
  const definition = channelDefinition(args.kind);
  // Checked before the provider is asked for anything.
  const defaults = await defaultColumns({
    definition,
    projectId: args.projectId,
    body: args.default,
    writer: args.writer,
  });

  let row: InstanceType<(typeof db)['Channel']>;
  try {
    row = await writeWithinRecordQuotas({
      metric: 'channels',
      subject: projectSubject({
        projectId: args.projectId,
        apiKeyPublicId: null,
      }),
      adds: async () => {
        return args.active !== false;
      },
      write: async (transaction) => {
        const fields = await definition.connection.connect({
          config: args.config ?? {},
          credentials: args.credentials ?? {},
          assertFree: async (routingKey) => {
            const where = { kind: args.kind, routingKey };
            const held = await db.Channel.count({ where, transaction });
            if (held > 0) throw alreadyConnected(args.kind);
          },
        });
        return db.Channel.create(
          {
            projectId: args.projectId,
            kind: args.kind,
            ...defaults,
            ...connectionColumns(fields),
            ...settingsColumns(args),
          },
          { transaction }
        );
      },
    });
  } catch (error) {
    return throwOnConnected({ error, kind: args.kind });
  }

  const channel = await channelRecords.reload(row);
  try {
    await definition.connection.provision?.({
      channel: connectedChannel(channel),
      saveConfig: async (config) => {
        await channel.update({ config });
      },
    });
  } catch (error) {
    await teardownQuietly(channel);
    await row.destroy();
    throw error;
  }
  return mapChannel(channel);
};

export const listChannels = (args: {
  projectIds: ProjectScope;
  policyWhere?: Record<string, unknown>;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedChannel>> => {
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds: args.projectIds },
    where: { ...projectScopeWhere(args), ...args.policyWhere },
    order: [['createdAt', 'DESC']],
    model: db.Channel,
    query: ({ where, limit, order }) => {
      return db.Channel.findAll({
        where,
        include: channelIncludes(),
        order,
        limit,
      });
    },
    map: mapChannel,
  });
};

export const getChannel = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<MappedChannel> => {
  return mapChannel(await channelRecords.getByPublicId(args));
};

/** A channel read inside a transaction, as `GET` answers it. */
export const readChannelIn = async (args: {
  row: { id?: unknown };
  transaction: Transaction;
}): Promise<MappedChannel> => {
  return mapChannel(
    await channelRecords.reload(args.row, { transaction: args.transaction })
  );
};

/** Runs an edit of a channel; one that enables it answers to the quotas first. */
const writeActivation = (args: {
  row: ChannelRow;
  activates: boolean;
  write: (transaction: Transaction | undefined) => Promise<void>;
}): Promise<void> => {
  const { row, write } = args;
  if (!args.activates) return write(undefined);
  return writeWithinRecordQuotas({
    metric: 'channels',
    subject: projectSubject({ projectId: row.projectId, apiKeyPublicId: null }),
    adds: async (transaction) => {
      const stored = await db.Channel.findByPk(row.id as number, {
        attributes: ['active'],
        transaction,
        lock: true,
        rejectOnEmpty: true,
      });
      return !stored.active;
    },
    write,
  });
};

export const updateChannel = async (
  args: ChannelSettings & {
    id: string;
    projectIds?: number[];
    /** Accepted so a caller sending the full desired state is refused another kind. */
    kind?: string;
    config?: Record<string, unknown>;
    credentials?: Record<string, unknown>;
    default?: ChannelDefaultBody;
    writer: Writer;
  }
): Promise<MappedChannel> => {
  log('updateChannel: id=%s', args.id);
  const row = await channelRecords.getByPublicId(args);
  if (args.kind !== undefined && args.kind !== row.kind) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `\`kind\` is fixed once a channel is connected: this one is '${row.kind}'.`,
      { field: 'kind' }
    );
  }
  const definition = definitionOf(row);
  const channelDbId = row.id as number;

  // An edit that leaves the action alone still holds its writer to the agent.
  if (!args.default) {
    await assertWriterHolds({
      carrier: 'channels',
      writer: args.writer,
      projectId: row.projectId,
      carried: { actions: await startsOfRow(row) },
    });
  }
  const defaults = args.default
    ? await defaultColumns({
        definition,
        projectId: row.projectId,
        body: args.default,
        writer: args.writer,
      })
    : {};
  const reconnects =
    args.config !== undefined || args.credentials !== undefined;
  const write = async (gate: Transaction | undefined): Promise<void> => {
    const connection = reconnects
      ? connectionColumns(
          await definition.connection.update({
            channel: connectedChannel(row),
            config: args.config,
            credentials: args.credentials,
          })
        )
      : {};
    await writeRouting({
      channelDbId,
      transaction: gate,
      write: async (transaction) => {
        await db.Channel.update(
          { ...settingsColumns(args), ...defaults, ...connection },
          { where: { id: channelDbId }, transaction }
        );
        // The provider may accept what it refused of the earlier settings, and
        // a disabled channel answers nothing it missed.
        await db.ChannelConnection.update(
          {
            rejection: null,
            ...(args.active === false && { resumeState: null }),
          },
          { where: { channelId: channelDbId }, transaction }
        );
      },
    });
  };

  try {
    await writeActivation({ row, activates: args.active === true, write });
  } catch (error) {
    return throwOnConnected({ error, kind: row.kind });
  }
  return mapChannel(await channelRecords.reload(row));
};

export const deleteChannel = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<void> => {
  log('deleteChannel: id=%s', args.id);
  const row = await channelRecords.getByPublicId(args);
  // Nothing new arrives while its conversations are erased.
  await row.update({ active: false });
  await teardownQuietly(row);
  const { mintedActors } = await eraseChannelConversations({
    id: row.id as number,
    publicId: row.publicId,
    projectId: row.projectId,
  });
  await row.destroy();
  for (const id of mintedActors) await deleteActor({ id });
};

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
