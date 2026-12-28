import createDebug from 'debug';

import { db } from '../db';
import type { DomainError } from '../errors';
import { type EndUserPayer, findActorSpendBinding } from './actorSpendBindings';
import type { CallSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { multiplyLedgerDecimals } from './ledgerAmounts';
import {
  type AccountFloor,
  chargeWithinTransaction,
  formatFloorAmount,
  readAccountFloor,
} from './ledgerInternal';
import { loggableError } from './loggableError';
import { unpayable } from './spendBindingCharges';
import { spendRefusal } from './stepRefusal';

/**
 * Where an actor spend binding meets the meter: each priced row an end user
 * spent is a transfer from its payer's account (the group the call acts in,
 * else the actor), and new spend that payer cannot pay is refused. Every ledger read and write goes through
 * `lib/ledgerInternal.ts`.
 */

const log = createDebug('naturali-engine:actor-spend-bindings');

type UsageEventRow = InstanceType<typeof db.UsageEvent>;

const chargeInSavepoint = async (args: {
  binding: InstanceType<typeof db.ActorSpendBinding>;
  event: UsageEventRow;
  subject: CallSubject;
  payer: EndUserPayer;
  transaction: Transaction;
}): Promise<void> => {
  const { binding, event, subject } = args;
  const project = await db.Project.findByPk(event.projectId, {
    attributes: ['publicId'],
    transaction: args.transaction,
  });
  const charged = await chargeWithinTransaction({
    ledgerId: binding.ledgerId,
    from: args.payer.accountKey,
    to: binding.toKey,
    cost: multiplyLedgerDecimals({
      value: String(event.costUsd),
      factor: String(binding.unitsPerUsd),
    }),
    externalRef: event.publicId,
    description: `${event.meterType} ${event.model}`,
    metadata: {
      project_id: project?.publicId ?? null,
      actor_id: subject.actor?.publicId ?? null,
      actor_group_id: subject.actorGroupPublicId,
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
  subject: CallSubject;
  payer: EndUserPayer;
  outer: Transaction;
}): Promise<void> => {
  await db.sequelize.transaction(
    { transaction: args.outer },
    async (transaction) => {
      const binding = await findActorSpendBinding({
        projectId: args.subject.projectId,
        transaction,
      });
      if (!binding) return;
      await chargeInSavepoint({ ...args, binding, transaction });
    }
  );
};

/**
 * Charges a priced usage event to its subject's payer, in the ledger of its
 * project's actor spend binding, in the transaction that writes the event, inside a savepoint: a charge that fails (a missing or frozen
 * account) is reported and never loses the event. The event's id is the
 * transfer's `external_ref`, so the charge is written once per ledger.
 */
export const chargeActorUsageEvent = async (args: {
  event: UsageEventRow;
  subject: CallSubject;
  transaction: Transaction;
}): Promise<void> => {
  const { event, subject } = args;
  const { payer } = subject;
  if (!payer) return;
  if (event.costUsd === null || Number(event.costUsd) <= 0) return;
  await chargeWithinSavepoint({
    event,
    subject,
    payer,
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

const PAYER_NOUN: Record<EndUserPayer['type'], string> = {
  actor: 'Actor',
  actor_group: 'Actor group',
};

const refusal = (args: {
  subject: CallSubject;
  payer: EndUserPayer;
  floor: AccountFloor | null;
}): DomainError => {
  const { floor, payer, subject } = args;
  const cannotPay = `${PAYER_NOUN[payer.type]} '${payer.publicId}' cannot pay for new spend`;
  return spendRefusal({
    code: 'ACTOR_SPEND_UNPAYABLE',
    message: floor
      ? `${cannotPay}: its account is at its floor.`
      : `${cannotPay}: it has no account in the binding's ledger.`,
    meta: {
      actor_id: subject.actor?.publicId ?? null,
      actor_group_id: subject.actorGroupPublicId,
      account_key: payer.accountKey,
      balance: floor && formatFloorAmount({ floor, minor: floor.balance }),
      min_balance:
        floor && formatFloorAmount({ floor, minor: floor.minBalance }),
    },
  });
};

/**
 * Refuses new spend its project's actor spend binding cannot charge: the
 * subject's payer has no account, or its account is frozen or at its floor
 * (`at_floor`) or below it (`below_floor`). Asked by every admission whose
 * spend an end user pays; work already running is never stopped. A subject
 * with no payer is never refused here.
 */
export const assertActorSpendPayable = async (args: {
  subject: CallSubject;
}): Promise<void> => {
  const { subject } = args;
  const { payer, projectId } = subject;
  if (!payer) return;
  const binding = await findActorSpendBinding({ projectId });
  if (!binding) return;
  const floor = await readAccountFloor({
    ledgerId: binding.ledgerId,
    key: payer.accountKey,
  });
  if (floor && !unpayable({ refuseAt: binding.refuseAt, floor })) return;
  log(
    'assertActorSpendPayable: refused project=%d account=%s binding=%s',
    projectId,
    payer.accountKey,
    binding.publicId
  );
  throw refusal({ subject, payer, floor });
};
