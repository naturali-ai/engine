import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { SocketRefusal } from './channelDefinition';
import type { ChannelRow } from './channelRecords';
import type { Transaction } from './dbTransaction';
import { holdLease, newLeaseToken } from './leases';
import { loggableError } from './loggableError';
import type { StoredError } from './storedError';

/**
 * Who holds a channel's socket: at most one process, for as long as it renews
 * its lease. The database's clock alone decides when one lapses, and a holder
 * that cannot renew lets go before that.
 */

const log = createDebug('naturali-engine:channel-socket');

const LEASE_TTL_SECONDS = 30;
const RENEW_MS = 10_000;
/** A holder lets go this long before another may take the lease. */
const MARGIN_MS = 5000;

export type SocketLease = { channelDbId: number; token: string };

const leaseEnd = () => {
  return db.sequelize.literal(
    `now() + interval '${LEASE_TTL_SECONDS} seconds'`
  );
};

const heldWhere = (lease: SocketLease) => {
  return { channelId: lease.channelDbId, leaseToken: lease.token };
};

/** Writes what only the holder may; whether it still is. */
export const writeAsHolder = async (args: {
  lease: SocketLease;
  values: { resumeState: Record<string, unknown> | null };
}): Promise<boolean> => {
  const [written] = await db.ChannelConnection.update(args.values, {
    where: heldWhere(args.lease),
  });
  return written === 1;
};

const tryTaking = async (lease: SocketLease): Promise<boolean> => {
  const [taken] = await db.ChannelConnection.update(
    { leaseToken: lease.token, leaseExpiresAt: leaseEnd() },
    {
      where: {
        channelId: lease.channelDbId,
        rejection: null,
        [Op.or]: [
          { leaseExpiresAt: null },
          { leaseExpiresAt: { [Op.lt]: db.sequelize.literal('now()') } },
        ],
      },
    }
  );
  return taken === 1;
};

/** The lease; `null` while another process holds it or the provider refuses it. */
export const takeSocketLease = async (args: {
  channelDbId: number;
}): Promise<SocketLease | null> => {
  const { channelDbId } = args;
  const lease = { channelDbId, token: newLeaseToken() };
  if (await tryTaking(lease)) return lease;
  // Every process asks each second, so only a channel with no row inserts one:
  // an insert that conflicts still spends an id.
  const where = { channelId: channelDbId };
  if ((await db.ChannelConnection.count({ where })) > 0) return null;
  await db.ChannelConnection.bulkCreate([where], { ignoreDuplicates: true });
  return (await tryTaking(lease)) ? lease : null;
};

/**
 * Renews the lease until `release`. `onLost` runs once, when another process
 * took it or it could not be renewed in time.
 */
export const keepSocketLease = (args: {
  lease: SocketLease;
  onLost: () => void;
}): { release: () => void } => {
  const { lease, onLost } = args;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const extend = (askedAt: number): void => {
    clearTimeout(deadline);
    const left = LEASE_TTL_SECONDS * 1000 - MARGIN_MS;
    deadline = setTimeout(onLost, left - (Date.now() - askedAt));
    deadline.unref();
  };
  extend(Date.now());
  const heartbeat = holdLease({
    intervalMs: RENEW_MS,
    renew: async () => {
      const askedAt = Date.now();
      const [renewed] = await db.ChannelConnection.update(
        { leaseExpiresAt: leaseEnd() },
        { where: heldWhere(lease) }
      );
      if (renewed === 1) extend(askedAt);
      return renewed === 1;
    },
    onLost,
    onError: (error) => {
      log('renew: channel=%d %o', lease.channelDbId, loggableError(error));
    },
  });
  return {
    release: () => {
      clearTimeout(deadline);
      heartbeat.release();
    },
  };
};

/** Lets another process open the socket at once, from the saved state or afresh. */
export const releaseSocketLease = async (args: {
  lease: SocketLease;
  resumable: boolean;
}): Promise<void> => {
  await db.ChannelConnection.update(
    {
      leaseToken: null,
      leaseExpiresAt: null,
      ...(!args.resumable && { resumeState: null }),
    },
    { where: heldWhere(args.lease) }
  );
};

/**
 * Records why the provider refused the connection, which keeps it closed,
 * unless the channel changed since: then it is worth another try.
 */
export const recordSocketRefusal = async (args: {
  lease: SocketLease;
  refusal: SocketRefusal;
  isUnchanged: (channel: ChannelRow | null) => boolean;
}): Promise<void> => {
  const { lease, refusal } = args;
  await db.sequelize.transaction(async (transaction: Transaction) => {
    const channel = await db.Channel.findByPk(lease.channelDbId, {
      transaction,
      lock: true,
    });
    if (!args.isUnchanged(channel)) return;
    const rejection: StoredError = {
      code: 'CHANNEL_CONNECTION_REFUSED',
      message: refusal.message,
      meta: {
        reason: refusal.reason,
        provider_code: refusal.providerCode,
        refused_at: new Date().toISOString(),
      },
    };
    await db.ChannelConnection.update(
      { rejection },
      { where: heldWhere(lease), transaction }
    );
  });
};
