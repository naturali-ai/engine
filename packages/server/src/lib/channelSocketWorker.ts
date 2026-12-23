import createDebug from 'debug';

import { db } from '../db';
import type {
  ChannelTransport,
  SocketRefusal,
  SocketStop,
} from './channelDefinition';
import { type ChannelRow, connectedChannel } from './channelRecords';
import { listChannelDefinitions } from './channelRegistry';
import {
  keepSocketLease,
  recordSocketRefusal,
  releaseSocketLease,
  type SocketLease,
  takeSocketLease,
} from './channelSocketLease';
import {
  connectionFingerprint,
  openSocketSession,
} from './channelSocketSession';
import { loggableError } from './loggableError';
import { isModuleBuiltIn } from './optionalModules';
import { createScheduler } from './scheduler';

/**
 * Holds the sockets of the channels that receive on one. Every process looks
 * for a channel no other holds, so one that stops or dies is replaced by any.
 * A stop hands each session over: its lease is released once the last event
 * taken is stored and the position saved.
 */

const log = createDebug('naturali-engine:channel-socket');

const MAX_REOPEN_MS = 60_000;

type SocketTransport = Extract<ChannelTransport, { type: 'socket' }>;

const socketOf = (channel: ChannelRow): SocketTransport | undefined => {
  return listChannelDefinitions()
    .find(({ kind }) => {
      return kind === channel.kind;
    })
    ?.transports.find((transport): transport is SocketTransport => {
      return transport.type === 'socket';
    });
};

type Held = {
  fingerprint: string;
  abort: AbortController;
  ended: Promise<void>;
};

const close = (args: { held: Held; stop: SocketStop }): void => {
  args.held.abort.abort(args.stop);
};

/** Runs one socket to its end; whether the provider refused it. */
const runSocket = async (args: {
  channel: ChannelRow;
  transport: SocketTransport;
  lease: SocketLease;
  fingerprint: string;
  abort: AbortController;
}): Promise<boolean> => {
  const { abort, channel, fingerprint, lease } = args;
  const kept = keepSocketLease({
    lease,
    onLost: () => {
      log('runSocket: channel=%s lost its lease', channel.publicId);
      abort.abort('handover' satisfies SocketStop);
    },
  });
  let refusal: SocketRefusal | void = undefined;
  try {
    const session = await openSocketSession({
      channel,
      lease,
      signal: abort.signal,
    });
    log(
      'runSocket: channel=%s opening resumes=%s',
      channel.publicId,
      session.resumeState !== null
    );
    refusal = await args.transport.run(session);
    if (refusal) {
      log('runSocket: channel=%s refused %o', channel.publicId, refusal);
      await recordSocketRefusal({
        lease,
        refusal,
        isUnchanged: (current) => {
          return (
            current !== null &&
            connectionFingerprint(connectedChannel(current)) === fingerprint
          );
        },
      });
    }
    return refusal !== undefined;
  } finally {
    kept.release();
    const over = abort.signal.reason === 'over' || refusal !== undefined;
    await releaseSocketLease({ lease, resumable: !over });
    log('runSocket: channel=%s closed over=%s', channel.publicId, over);
  }
};

/** The sockets one process holds, by their channel's database id. */
type Sockets = {
  held: Map<number, Held>;
  /** When a channel whose socket ended by itself may open another. */
  reopenAt: Map<number, { failures: number; at: number }>;
  stopping: boolean;
};

const delayReopening = (args: {
  sockets: Sockets;
  channelDbId: number;
}): void => {
  const { channelDbId } = args;
  const { reopenAt } = args.sockets;
  const failures = (reopenAt.get(channelDbId)?.failures ?? 0) + 1;
  const delay = Math.min(MAX_REOPEN_MS, 1000 * 2 ** (failures - 1));
  reopenAt.set(channelDbId, { failures, at: Date.now() + delay });
};

const open = async (args: {
  sockets: Sockets;
  channel: ChannelRow;
  transport: SocketTransport;
  fingerprint: string;
}): Promise<void> => {
  const { channel, fingerprint, sockets, transport } = args;
  const channelDbId = channel.id as number;
  const lease = await takeSocketLease({ channelDbId });
  if (!lease) return;
  const abort = new AbortController();
  if (sockets.stopping) abort.abort('handover' satisfies SocketStop);
  const openedAt = Date.now();
  const ended = runSocket({ channel, transport, lease, fingerprint, abort })
    .catch((error: unknown) => {
      log('open: channel=%d ended %o', channelDbId, loggableError(error));
      return false;
    })
    .then((refused) => {
      sockets.held.delete(channelDbId);
      if (Date.now() - openedAt > MAX_REOPEN_MS) {
        sockets.reopenAt.delete(channelDbId);
      }
      if (!refused && !abort.signal.aborted) {
        delayReopening({ sockets, channelDbId });
      }
    });
  sockets.held.set(channelDbId, { fingerprint, abort, ended });
};

/** Closes the socket of a changed channel, and opens one none holds. */
const settle = async (args: {
  sockets: Sockets;
  channel: ChannelRow;
}): Promise<void> => {
  const { channel, sockets } = args;
  const transport = socketOf(channel);
  if (!transport) return;
  const channelDbId = channel.id as number;
  const fingerprint = connectionFingerprint(connectedChannel(channel));
  const held = sockets.held.get(channelDbId);
  if (held) {
    if (held.fingerprint !== fingerprint) close({ held, stop: 'over' });
    return;
  }
  if (Date.now() < (sockets.reopenAt.get(channelDbId)?.at ?? 0)) return;
  await open({ sockets, channel, transport, fingerprint });
};

/** Makes the sockets held the ones the stored channels want. */
const reconcile = async (sockets: Sockets): Promise<void> => {
  const channels: ChannelRow[] = await db.Channel.findAll({
    where: { active: true, transport: 'socket' },
  });
  const wanted = new Set(
    channels.map(({ id }) => {
      return id as number;
    })
  );
  for (const [channelDbId, held] of sockets.held) {
    if (!wanted.has(channelDbId)) close({ held, stop: 'over' });
  }
  await Promise.all(
    channels.map(async (channel) => {
      await settle({ sockets, channel }).catch((error: unknown) => {
        log('reconcile: channel=%s %o', channel.publicId, loggableError(error));
      });
    })
  );
};

/** Hands every session over, waiting up to `timeoutMs` for them to be saved. */
const handOver = async (args: {
  sockets: Sockets;
  timeoutMs: number;
}): Promise<void> => {
  const held = [...args.sockets.held.values()];
  for (const socket of held) close({ held: socket, stop: 'handover' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, args.timeoutMs);
  });
  const ends = held.map(({ ended }) => {
    return ended;
  });
  await Promise.race([Promise.all(ends), timeout]);
  clearTimeout(timer);
  log('handOver: %d socket(s)', held.length);
};

/** One process's hold on the sockets. */
export const createSocketWorker = () => {
  const sockets: Sockets = {
    held: new Map(),
    reopenAt: new Map(),
    stopping: false,
  };
  let sweeping: Promise<void> | null = null;

  /** One look at every channel, never two at once; the sockets it then holds. */
  const sweep = async (): Promise<number> => {
    if (sockets.stopping) return 0;
    sweeping ??= reconcile(sockets).finally(() => {
      sweeping = null;
    });
    await sweeping;
    return sockets.held.size;
  };

  const scheduler = createScheduler({
    log,
    defaultIntervalMs: 1000,
    envVar: 'CHANNEL_WORKER_INTERVAL_MS',
    disabledEnvVar: 'CHANNEL_WORKER_DISABLED',
    sweeps: [sweep],
  });

  return {
    sweep,
    start: (): void => {
      // Off, the module is not built in: no socket opens.
      if (!isModuleBuiltIn('channels')) return;
      sockets.stopping = false;
      scheduler.start();
    },
    stop: async (args: { timeoutMs: number }): Promise<void> => {
      sockets.stopping = true;
      scheduler.stop();
      await Promise.allSettled([sweeping]);
      await handOver({ sockets, timeoutMs: args.timeoutMs });
    },
  };
};

const worker = createSocketWorker();

export const startChannelSocketWorker = worker.start;
export const stopChannelSocketWorker = worker.stop;
