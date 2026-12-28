import { USAGE_EVENT_DURABLE_IDS } from '@naturali/engine-postgresdb';

import { db } from '../db';
import { chargeActorUsageEvent } from './actorSpendBindingCharges';
import type { CallSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { loggableError } from './loggableError';
import { chargeUsageEvent } from './spendBindingCharges';
import { asSqlRow } from './sqlRow';

type DurablePair = (typeof USAGE_EVENT_DURABLE_IDS)[number];

type ForeignKeyValues = { [K in DurablePair['foreignKey']]?: number | null };

/**
 * What a meter writes beside its subject, which alone sets the event's
 * project, agent, actor and group. The public ids of `USAGE_EVENT_DURABLE_IDS` are read
 * from the row each FK names ({@link withDurablePublicIds}), so no meter derives
 * one that could disagree with its FK. Two public ids may be given alone: an
 * embedding made before its generation's row commits names the generation with
 * no FK yet, and a native tool has no row to name.
 */
export type UsageEventDefaults = Omit<
  ForeignKeyValues,
  'agentId' | 'actorId'
> & {
  generationPublicId?: string | null;
  toolPublicId?: string | null;
  nodeId?: string | null;
  triggerId?: string | null;
  actionId?: string | null;
  source?: string | null;
  outcome?: string | null;
  guardrailIds?: string[] | null;
  meterType: string;
  provider: string;
  model: string;
  costUsd: string | null;
  idempotencyKey: string;
};

/**
 * `values` plus the public id of every attribution FK it sets, read in one
 * query. Every write that sets an FK on a usage event goes through here, which
 * is what keeps `totals.distinct` counting an entity after it is deleted.
 */
export const withDurablePublicIds = async <T extends ForeignKeyValues>(args: {
  values: T;
  transaction?: Transaction;
}): Promise<T & Record<string, unknown>> => {
  const set = USAGE_EVENT_DURABLE_IDS.filter((pair) => {
    return typeof args.values[pair.foreignKey] === 'number';
  });
  if (set.length === 0) return args.values;

  const selects = set.map((pair) => {
    return `(SELECT public_id FROM ${pair.table} WHERE id = :${pair.foreignKey}) AS "${pair.publicId}"`;
  });
  const [rows] = await db.sequelize.query(`SELECT ${selects.join(', ')}`, {
    replacements: Object.fromEntries(
      set.map((pair) => {
        return [pair.foreignKey, args.values[pair.foreignKey]];
      })
    ),
    transaction: args.transaction,
  });
  return { ...args.values, ...asSqlRow(rows[0]) };
};

/**
 * The one insert path for a usage event, idempotent on `idempotencyKey`. A
 * new event is attributed to `subject` and charged, in the same transaction,
 * to its organization's spend binding and to the account `subject` names in
 * its project's actor spend binding.
 */
export const insertUsageEvent = async (args: {
  subject: CallSubject;
  defaults: UsageEventDefaults;
  transaction: Transaction;
}): Promise<[InstanceType<(typeof db)['UsageEvent']>, boolean]> => {
  const { subject, transaction } = args;
  const [event, created] = await db.UsageEvent.findOrCreate({
    where: { idempotencyKey: args.defaults.idempotencyKey },
    defaults: await withDurablePublicIds({
      values: {
        ...args.defaults,
        projectId: subject.projectId,
        agentId: subject.agent?.id ?? null,
        actorId: subject.actor?.id ?? null,
        actorGroupPublicId: subject.actorGroupPublicId,
      },
      transaction,
    }),
    transaction,
  });
  if (created) {
    await chargeUsageEvent({ event, subject, transaction });
    await chargeActorUsageEvent({ event, subject, transaction });
  }
  return [event, created];
};

/**
 * A usage event a meter could not write. Logged through `console.error` rather
 * than `debug`, which is off in production: the call it measured was billed by
 * the provider, and the log is the only record the event is missing.
 */
export const reportLostUsageEvent = (args: {
  recorder: string;
  detail: string;
  error: unknown;
}): void => {
  // eslint-disable-next-line no-console
  console.error(
    `${args.recorder}: usage event not written (${args.detail})`,
    loggableError(args.error)
  );
};
