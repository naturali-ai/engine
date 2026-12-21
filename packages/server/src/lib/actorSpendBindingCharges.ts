import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { actorPayerKey, findActorSpendBinding } from './actorSpendBindings';
import type { Transaction } from './dbTransaction';
import {
  type GenerationSpendRequest,
  resolveGenerationSpender,
} from './generationSpender';
import { multiplyLedgerDecimals } from './ledgerAmounts';
import {
  type AccountFloor,
  chargeWithinTransaction,
  formatFloorAmount,
  readAccountFloor,
} from './ledgerInternal';
import { loggableError } from './loggableError';
import { unpayable } from './spendBindingCharges';

/**
 * Where an actor spend binding meets the meter: each priced row attributed to
 * an actor is a transfer from that actor's account, and new spend an actor
 * cannot pay is refused. Every ledger read and write goes through
 * `lib/ledgerInternal.ts`.
 */

const log = createDebug('naturali-engine:actor-spend-bindings');

type UsageEventRow = InstanceType<typeof db.UsageEvent>;

const chargeInSavepoint = async (args: {
  binding: InstanceType<typeof db.ActorSpendBinding>;
  event: UsageEventRow;
  actorPublicId: string;
  transaction: Transaction;
}): Promise<void> => {
  const { binding, event } = args;
  const project = await db.Project.findByPk(event.projectId, {
    attributes: ['publicId'],
    transaction: args.transaction,
  });
  const charged = await chargeWithinTransaction({
    ledgerId: binding.ledgerId,
    from: actorPayerKey(args.actorPublicId),
    to: binding.toKey,
    cost: multiplyLedgerDecimals({
      value: String(event.costUsd),
      factor: String(binding.unitsPerUsd),
    }),
    externalRef: event.publicId,
    description: `${event.meterType} ${event.model}`,
    metadata: {
      project_id: project?.publicId ?? null,
      actor_id: args.actorPublicId,
      cost_usd: String(event.costUsd),
      units_per_usd: String(binding.unitsPerUsd),
      provider_id: event.aiProviderPublicId,
      source: event.source ?? event.meterType,
      usage_event_id: event.publicId,
    },
    transaction: args.transaction,
  });
  log(
    'chargeActorUsageEvent: binding=%s event=%s created=%s amount=%s',
    binding.publicId,
    event.publicId,
    String(charged.created),
    charged.amount.toString()
  );
};

const chargeWithinSavepoint = async (args: {
  event: UsageEventRow;
  actorPublicId: string;
  outer: Transaction;
}): Promise<void> => {
  await db.sequelize.transaction(
    { transaction: args.outer },
    async (transaction) => {
      const binding = await findActorSpendBinding({
        projectId: args.event.projectId,
        transaction,
      });
      if (!binding) return;
      await chargeInSavepoint({ ...args, binding, transaction });
    }
  );
};

/**
 * Charges a priced usage event attributed to an actor to that actor's account
 * in its project's actor spend binding, in the transaction that writes the
 * event, inside a savepoint: a charge that fails (a missing or frozen
 * account) is reported and never loses the event. The event's id is the
 * transfer's `external_ref`, so the charge is written once per ledger.
 */
export const chargeActorUsageEvent = async (args: {
  event: UsageEventRow;
  transaction: Transaction;
}): Promise<void> => {
  const { event } = args;
  const actorPublicId = event.actorPublicId;
  if (!actorPublicId) return;
  if (event.costUsd === null || Number(event.costUsd) <= 0) return;
  await chargeWithinSavepoint({
    event,
    actorPublicId,
    outer: args.transaction,
  }).catch((error: unknown) => {
    // `console.error`, not `debug`, which is off in production: the spend
    // happened, and the log is the only record the charge is missing.
    // eslint-disable-next-line no-console
    console.error(
      `chargeActorUsageEvent: usage event ${event.publicId} not charged`,
      loggableError(error)
    );
  });
};

const refusal = (args: {
  actorPublicId: string;
  floor: AccountFloor | null;
}): DomainError => {
  const { floor } = args;
  return new DomainError(
    'ACTOR_SPEND_UNPAYABLE',
    floor
      ? `Actor '${args.actorPublicId}' cannot pay for new spend: its account is at its floor.`
      : `Actor '${args.actorPublicId}' cannot pay for new spend: it has no account in the binding's ledger.`,
    {
      actor_id: args.actorPublicId,
      account_key: actorPayerKey(args.actorPublicId),
      balance: floor && formatFloorAmount({ floor, minor: floor.balance }),
      min_balance:
        floor && formatFloorAmount({ floor, minor: floor.minBalance }),
    }
  );
};

/**
 * Refuses new spend by `actorPublicId` in `projectId` when the project's
 * actor spend binding cannot charge it: the actor has no account, or its
 * account is frozen or at its floor (`at_floor`) or below it
 * (`below_floor`). Work already running is never stopped.
 */
export const assertActorSpendPayable = async (args: {
  projectId: number;
  actorPublicId: string | null;
}): Promise<void> => {
  const { actorPublicId } = args;
  if (!actorPublicId) return;
  const binding = await findActorSpendBinding({ projectId: args.projectId });
  if (!binding) return;
  const floor = await readAccountFloor({
    ledgerId: binding.ledgerId,
    key: actorPayerKey(actorPublicId),
  });
  if (floor && !unpayable({ refuseAt: binding.refuseAt, floor })) return;
  log(
    'assertActorSpendPayable: refused project=%d actor=%s binding=%s',
    args.projectId,
    actorPublicId,
    binding.publicId
  );
  throw refusal({ actorPublicId, floor });
};

/** {@link assertActorSpendPayable} for a new turn, on its spender. */
export const assertGenerationSpendPayable = async (
  args: GenerationSpendRequest
): Promise<void> => {
  const spender = await resolveGenerationSpender(args);
  if (!spender) return;
  await assertActorSpendPayable({
    projectId: spender.projectId,
    actorPublicId: spender.actor?.publicId ?? null,
  });
};
