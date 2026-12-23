import crypto from 'node:crypto';

import { db } from '../db';
import type { ConnectedChannel, SocketSession } from './channelDefinition';
import { acceptInbound } from './channelInbound';
import { type ChannelRow, connectedChannel } from './channelRecords';
import { type SocketLease, writeAsHolder } from './channelSocketLease';
import { isPlainObject } from './plainObject';
import { readSecretsEncryptionKey } from './secretsEncryptionKey';
import { stableDigest } from './stableDigest';

/**
 * Names the account and settings a socket connects with, keyed so that it says
 * nothing of the credentials: a change to either is another connection, which
 * resumes nothing of the earlier one.
 */
export const connectionFingerprint = (
  channel: Pick<ConnectedChannel, 'config' | 'credentials'>
): string => {
  const { config, credentials } = channel;
  return crypto
    .createHmac('sha256', readSecretsEncryptionKey())
    .update(stableDigest({ config, credentials }))
    .digest('hex');
};

/** A position as it is stored: for the connection it is of, and no other. */
export const storedState = (args: {
  fingerprint: string;
  state: Record<string, unknown>;
}): Record<string, unknown> => {
  return { connection: args.fingerprint, state: args.state };
};

const savedState = (args: {
  stored: Record<string, unknown> | null;
  fingerprint: string;
}): Record<string, unknown> | null => {
  const { fingerprint, stored } = args;
  if (stored?.connection !== fingerprint) return null;
  return isPlainObject(stored.state) ? stored.state : null;
};

/**
 * What a `socket` transport runs with. The position to resume from is saved
 * only once every event handed over before it is stored: a crash replays the
 * rest, and their keys drop the ones already in.
 */
export const openSocketSession = async (args: {
  channel: ChannelRow;
  lease: SocketLease;
  signal: AbortSignal;
}): Promise<SocketSession> => {
  const { channel, lease, signal } = args;
  const connected = connectedChannel(channel);
  const fingerprint = connectionFingerprint(connected);
  const connection = await db.ChannelConnection.findOne({
    where: { channelId: lease.channelDbId },
    rejectOnEmpty: true,
  });
  let stored: Promise<unknown> = Promise.resolve();

  /** An event of a channel disabled or deleted since is dropped. */
  const accept: SocketSession['onEvent'] = async (event) => {
    const active = await db.Channel.count({
      where: { id: lease.channelDbId, active: true },
    });
    if (active > 0) await acceptInbound({ channel, event });
  };

  return {
    channel: connected,
    resumeState: savedState({ stored: connection.resumeState, fingerprint }),
    signal,
    onEvent: (event) => {
      const accepted = accept(event);
      stored = Promise.all([stored, accepted]);
      // Reported by the save that follows it, and to the caller.
      stored.catch(() => {});
      return accepted;
    },
    saveResumeState: async (state) => {
      await stored;
      const held = await writeAsHolder({
        lease,
        values: { resumeState: storedState({ fingerprint, state }) },
      });
      if (!held) throw new Error('another process holds the socket');
    },
  };
};
