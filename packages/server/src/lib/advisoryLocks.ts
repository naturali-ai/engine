import createDebug from 'debug';

import type { SequelizeInstance, Transaction } from './dbTransaction';

const log = createDebug('naturali-engine:advisory-locks');

/**
 * The first key of a two-key `pg_advisory_xact_lock`, one per kind of row a
 * lock serializes writes on; the second key is that row's id. Distinct values
 * keep two kinds from contending on one id, and none equals the schema-sync
 * key (`SCHEMA_SYNC_LOCK_KEY` in `db.ts`).
 */
const ADVISORY_LOCK_NAMESPACES = {
  projectConcurrency: 0x50a7_c000,
  conversationWrites: 0x50a7_c001,
  firstAdminBootstrap: 0x50a7_c002,
  oauthConnectionRefresh: 0x50a7_c003,
  taskDependencyGraph: 0x50a7_c004,
  generationProgress: 0x50a7_c005,
  workflowStateCapacity: 0x50a7_c006,
  taskDependents: 0x50a7_c007,
  projectTriggerCount: 0x50a7_c008,
  organizationTriggerCount: 0x50a7_c009,
  projectQuotaIdentity: 0x50a7_c00a,
  organizationQuotaIdentity: 0x50a7_c00b,
  queueThread: 0x50a7_c00c,
  projectChannelCount: 0x50a7_c00d,
  organizationChannelCount: 0x50a7_c00e,
  webhookSends: 0x50a7_c00f,
  observationStream: 0x50a7_c010,
  projectDeletion: 0x50a7_c011,
  actionStop: 0x50a7_c012,
  legalHold: 0x50a7_c013,
  projectUnitReports: 0x50a7_c014,
  projectSubscriptions: 0x50a7_c015,
} as const;

export type AdvisoryLockNamespace = keyof typeof ADVISORY_LOCK_NAMESPACES;

/**
 * Blocks until this transaction holds the lock on `id` within `namespace`;
 * Postgres releases it when the transaction commits or rolls back.
 */
export const lockForTransaction = async (args: {
  sequelize: SequelizeInstance;
  transaction: Transaction;
  namespace: AdvisoryLockNamespace;
  id: number;
}): Promise<void> => {
  log('lockForTransaction: namespace=%s id=%d', args.namespace, args.id);
  await args.sequelize.query('SELECT pg_advisory_xact_lock(:ns, :id)', {
    replacements: { ns: ADVISORY_LOCK_NAMESPACES[args.namespace], id: args.id },
    transaction: args.transaction,
  });
};

/**
 * Holds the lock on `id` within `namespace` beside any other shared holder, or
 * answers false at once when a {@link lockForTransaction} holds it or waits.
 */
export const tryShareForTransaction = async (args: {
  sequelize: SequelizeInstance;
  transaction: Transaction;
  namespace: AdvisoryLockNamespace;
  id: number;
  /** Set by the same statement, until the transaction ends. */
  settings?: Record<string, string>;
}): Promise<boolean> => {
  log('tryShareForTransaction: namespace=%s id=%d', args.namespace, args.id);
  const set = Object.entries(args.settings ?? {}).map(([name, value]) => {
    return `, set_config('${name}', '${value}', true)`;
  });
  const [rows] = await args.sequelize.query(
    `SELECT pg_try_advisory_xact_lock_shared(:ns, :id) AS held${set.join('')}`,
    {
      replacements: {
        ns: ADVISORY_LOCK_NAMESPACES[args.namespace],
        id: args.id,
      },
      transaction: args.transaction,
    }
  );
  return (rows as [{ held: boolean }])[0].held;
};
