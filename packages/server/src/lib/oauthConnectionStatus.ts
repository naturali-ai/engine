import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import type { NaturaliEngineEventTypeFor } from './naturaliEngineEvents';
import {
  mapOauthConnection,
  type OauthConnectionRow,
  oauthConnections,
} from './oauthConnections';
import { emitLoadedRecordEvent } from './recordEvents';

const log = createDebug('naturali-engine:oauth-connections');

/**
 * The one writer of a connection's `connected` and `disconnected` status, so
 * every such move announces itself (pinned by
 * `tests/harness/oauthConnectionStatusChokepoint.test.mjs`).
 */

const announce = (args: {
  type: NaturaliEngineEventTypeFor<'oauth_connection'>;
  row: OauthConnectionRow;
  transaction: Transaction;
}): Promise<void> => {
  log('announce: type=%s connection=%s', args.type, args.row.publicId);
  return emitLoadedRecordEvent({
    transaction: args.transaction,
    type: args.type,
    projectId: args.row.projectId,
    resourceType: 'oauth_connection',
    resourceId: args.row.publicId,
    load: async ({ transaction }) => {
      return mapOauthConnection(
        await oauthConnections.reload(args.row, { transaction })
      );
    },
    place: () => {
      return {};
    },
  });
};

/** A completed authorization: announced every time, re-authorizations too. */
export const markOauthConnectionConnected = async (args: {
  row: OauthConnectionRow;
  columns: Record<string, unknown>;
}): Promise<void> => {
  const { row } = args;
  await db.sequelize.transaction(async (transaction) => {
    await row.update(
      { ...args.columns, status: 'connected', error: null },
      { transaction }
    );
    await announce({ type: 'oauth_connections.connected', row, transaction });
  });
};

/** Announced only when the status moves, in `transaction` or one of its own. */
export const markOauthConnectionDisconnected = async (args: {
  row: OauthConnectionRow;
  error: { code: string; message: string };
  transaction: Transaction | null;
}): Promise<void> => {
  const moved = args.row.status !== 'disconnected';
  log(
    'markOauthConnectionDisconnected: connection=%s moved=%s',
    args.row.publicId,
    moved
  );
  const write = async (transaction: Transaction) => {
    await args.row.update(
      { status: 'disconnected', error: args.error },
      { transaction }
    );
    if (!moved) return;
    await announce({
      type: 'oauth_connections.disconnected',
      row: args.row,
      transaction,
    });
  };
  await (args.transaction
    ? write(args.transaction)
    : db.sequelize.transaction(write));
};

/** Whether the actor has an account connected at some provider. */
export const hasConnectedAccount = async (args: {
  actorDbId: number;
  transaction: Transaction;
}): Promise<boolean> => {
  const connected = await db.OauthConnection.count({
    where: { actorId: args.actorDbId, status: 'connected' },
    transaction: args.transaction,
  });
  return connected > 0;
};
