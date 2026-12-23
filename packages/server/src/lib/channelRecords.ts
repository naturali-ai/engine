import { db } from '../db';
import { DomainError } from '../errors';
import {
  type ActionAgent,
  actionAgentInclude,
  actionOf,
  agentWarnings,
  type ChannelWarning,
} from './channelActions';
import type { ChannelDefinition, ConnectedChannel } from './channelDefinition';
import { storedChannelDefinition } from './channelRegistry';
import { senderRouteConflict } from './channelSenderRoutes';
import type { Transaction } from './dbTransaction';
import { isPlainObject } from './plainObject';
import { makeResourceAccessor } from './resourceAccessor';
import { decryptStoredSecret } from './secrets';

/** The channel row as routes, addresses and the channel's own writes read it. */

export type ChannelRow = InstanceType<(typeof db)['Channel']> & {
  project?: InstanceType<(typeof db)['Project']>;
};

type ChannelInclude =
  | { model: (typeof db)['Project']; as: string }
  | { model: (typeof db)['ChannelConnection']; as: string }
  | ReturnType<typeof actionAgentInclude>;

export const channelIncludes = (): ChannelInclude[] => {
  return [
    { model: db.Project, as: 'project' },
    { model: db.ChannelConnection, as: 'connection' },
    actionAgentInclude(),
  ];
};

export const channelRecords = makeResourceAccessor<ChannelRow>({
  model: () => {
    return db.Channel;
  },
  includes: channelIncludes,
  label: 'Channel',
});

/** The channel with its credentials decrypted, for its kind's code alone. */
export const connectedChannel = (row: ChannelRow): ConnectedChannel => {
  const stored = row.encryptedCredentials;
  const credentials: unknown = stored
    ? JSON.parse(
        decryptStoredSecret({ stored, label: `channel ${row.publicId}` })
      )
    : {};
  return {
    id: row.publicId,
    config: row.config,
    credentials: isPlainObject(credentials) ? credentials : {},
  };
};

export const definitionOf = (
  row: Pick<ChannelRow, 'kind'>
): ChannelDefinition => {
  return storedChannelDefinition(row.kind);
};

/**
 * Runs a write that may change which agent answers, one at a time per channel,
 * and refuses it when a route chosen by who sends would then move a shared
 * conversation to another agent.
 */
export const writeRouting = async <T>(args: {
  channelDbId: number;
  /** One already open, which the write then joins. */
  transaction?: Transaction;
  write: (transaction: Transaction) => Promise<T>;
}): Promise<T> => {
  const run = async (transaction: Transaction): Promise<T> => {
    await db.Channel.findByPk(args.channelDbId, { transaction, lock: true });
    const written = await args.write(transaction);
    const channel = await db.Channel.findByPk(args.channelDbId, {
      transaction,
      rejectOnEmpty: true,
    });
    const conflict = senderRouteConflict({
      definition: definitionOf(channel),
      routes: await db.ChannelRoute.findAll({
        where: { channelId: args.channelDbId, active: true },
        transaction,
      }),
      channelDefault: actionOf(channel),
    });
    if (conflict) {
      throw new DomainError(
        'SENDER_ROUTE_AGENT_MISMATCH',
        `On '${conflict.surface}' several people share a conversation, so a route chosen by who sends answers there with \`message\`, \`silence\` or the \`${conflict.action}\` of '${conflict.agent_id}' the conversation can also reach.`,
        conflict
      );
    }
    return written;
  };
  return args.transaction
    ? run(args.transaction)
    : db.sequelize.transaction(run);
};

/** What a stored action or surface will not do as its writer may expect. */
export const routingWarnings = (args: {
  channel: ChannelRow;
  agent: ActionAgent | null | undefined;
  surface: string | null;
}): ChannelWarning[] => {
  const { channel, surface } = args;
  const { connection } = definitionOf(channel);
  const unreachable =
    surface !== null &&
    connection.reaches?.({ config: channel.config, surface }) === false;
  return [
    ...agentWarnings(args.agent),
    ...(unreachable
      ? [
          {
            code: 'unreachable_surface' as const,
            message: `The channel's \`config\` delivers no message of '${surface}'.`,
          },
        ]
      : []),
  ];
};
