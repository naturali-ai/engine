import createDebug from 'debug';

import { db } from '../db';
import {
  type DomainError,
  organizationQuotaRefusal,
  relayedRefusal,
} from '../errors';
import type { CallSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { formatLedgerAmount } from './ledgerAmounts';
import {
  type AccountFloor,
  chargeWithinTransaction,
  formatFloorAmount,
  readAccountFloor,
} from './ledgerInternal';
import { loggableError } from './loggableError';
import { emitLoadedRecordEvent } from './recordEvents';
import {
  assertWithinMonthlyLimit,
  type MonthlyLimitCrossing,
  recordMonthlyCharge,
} from './spendBindingMonthlyLimit';
import {
  findProjectSpendBinding,
  getSpendBinding,
  type SpendBindingRow,
} from './spendBindings';
import { spendRefusal } from './stepRefusal';
import { EMBEDDING_USAGE_SOURCE } from './usageEmbeddingRecording';

/**
 * Where a spend binding meets the meter: each priced row it charges is a
 * transfer from its payer, and new spend its payer cannot pay is refused.
 * Every ledger read and write goes through `lib/ledgerInternal.ts`.
 */

const log = createDebug('naturali-engine:spend-bindings');

type UsageEventRow = InstanceType<typeof db.UsageEvent>;

/** The only meter whose spend a binding pays: model tokens and embeddings. */
const CHARGED_METER = 'llm_tokens';

/**
 * Whether a provider's spend is billed to the binding: `{}` bills every
 * provider; otherwise only one whose tag carries a value listed under its key.
 */
export const providerIsBilled = (args: {
  providerSystemTags: Record<string, string>;
  charges: Record<string, string[]>;
}): boolean => {
  const keys = Object.keys(args.charges);
  if (keys.length === 0) return true;
  return keys.some((key) => {
    return (
      Object.hasOwn(args.providerSystemTags, key) &&
      args.charges[key].includes(args.providerSystemTags[key])
    );
  });
};

/**
 * What a call spends, asked of a binding before the call and of its usage
 * event after: a model call on each provider it may bill, or an embedding.
 */
export type SpendSubject =
  | { kind: 'embedding' }
  | { kind: 'model'; aiProviderIds: Array<number | null> };

/**
 * Whether the binding pays for `subject`: the one answer the charge and the
 * refusal read, so a binding never refuses spend it would not charge.
 */
const chargesSubject = async (args: {
  binding: SpendBindingRow;
  subject: SpendSubject;
  transaction?: Transaction;
}): Promise<boolean> => {
  const { binding, subject } = args;
  if (subject.kind === 'embedding') return binding.chargesEmbeddings;
  for (const aiProviderId of subject.aiProviderIds) {
    const provider =
      aiProviderId === null
        ? null
        : await db.AiProvider.findByPk(aiProviderId, {
            attributes: ['systemTags'],
            transaction: args.transaction,
          });
    if (
      providerIsBilled({
        providerSystemTags: provider?.systemTags ?? {},
        charges: binding.chargesProviderSystemTags,
      })
    ) {
      return true;
    }
  }
  return false;
};

const isCharged = async (args: {
  binding: SpendBindingRow;
  event: UsageEventRow;
  transaction: Transaction;
}): Promise<boolean> => {
  const { event } = args;
  if (event.meterType !== CHARGED_METER) return false;
  return chargesSubject({
    binding: args.binding,
    subject:
      event.source === EMBEDDING_USAGE_SOURCE
        ? { kind: 'embedding' }
        : { kind: 'model', aiProviderIds: [event.aiProviderId] },
    transaction: args.transaction,
  });
};

type BalanceEvent =
  | 'spend_bindings.balance_low'
  | 'spend_bindings.balance_depleted'
  | 'spend_bindings.refused';

/** `null` for spend the operator charged, which names no project. */
const projectPublicId = async (args: {
  projectId: number | null;
  transaction: Transaction | null;
}): Promise<string | null> => {
  if (args.projectId === null) return null;
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['publicId'],
    transaction: args.transaction ?? undefined,
  });
  return project?.publicId ?? null;
};

const emitBalanceEvent = async (args: {
  type: BalanceEvent;
  binding: SpendBindingRow;
  floor: AccountFloor | null;
  chargedProjectId: number | null;
  transaction: Transaction | null;
}): Promise<void> => {
  const chargedProjectId = await projectPublicId({
    projectId: args.chargedProjectId,
    transaction: args.transaction,
  });
  const floor = args.floor;
  await emitLoadedRecordEvent({
    transaction: args.transaction,
    type: args.type,
    projectId: args.binding.projectId,
    resourceType: 'spend_binding',
    resourceId: args.binding.publicId,
    load: () => {
      return getSpendBinding({
        id: args.binding.publicId,
        transaction: args.transaction ?? undefined,
      });
    },
    facts: {
      balance: floor && formatFloorAmount({ floor, minor: floor.balance }),
      min_balance:
        floor && formatFloorAmount({ floor, minor: floor.minBalance }),
      charged_project_id: chargedProjectId,
    },
    place: () => {
      return {};
    },
  });
};

const emitMonthlyLimitExceeded = async (args: {
  binding: SpendBindingRow;
  crossing: MonthlyLimitCrossing;
  scale: number;
  chargedProjectId: number | null;
  transaction: Transaction | null;
}): Promise<void> => {
  const chargedProjectId = await projectPublicId({
    projectId: args.chargedProjectId,
    transaction: args.transaction,
  });
  const amount = (minor: bigint) => {
    return formatLedgerAmount({ minor, scale: args.scale });
  };
  await emitLoadedRecordEvent({
    transaction: args.transaction,
    type: 'spend_bindings.monthly_limit_exceeded',
    projectId: args.binding.projectId,
    resourceType: 'spend_binding',
    resourceId: args.binding.publicId,
    load: () => {
      return getSpendBinding({
        id: args.binding.publicId,
        transaction: args.transaction ?? undefined,
      });
    },
    facts: {
      used: amount(args.crossing.used),
      limit: amount(args.crossing.limit),
      charged_project_id: chargedProjectId,
    },
    place: () => {
      return {};
    },
  });
};

/** The events a charge of `amount` that left `payer` fires. */
const crossings = (args: {
  binding: SpendBindingRow;
  amount: bigint;
  payer: AccountFloor;
}): BalanceEvent[] => {
  const { balance, minBalance } = args.payer;
  if (balance === null) return [];
  const before = balance + args.amount;
  const crossed = (line: bigint) => {
    return before > line && balance <= line;
  };
  const events: BalanceEvent[] = [];
  const low = args.binding.lowBalance;
  if (low !== null && crossed(BigInt(low))) {
    events.push('spend_bindings.balance_low');
  }
  if (minBalance !== null && crossed(minBalance)) {
    events.push('spend_bindings.balance_depleted');
  }
  return events;
};

/**
 * One transfer from the binding's payer, counted in its month and storing the
 * events it crosses in `transaction`. A reference already charged answers
 * `created: false` and counts nothing.
 */
export const chargeBinding = async (args: {
  binding: SpendBindingRow;
  cost: string;
  externalRef: string;
  description: string;
  metadata: Record<string, unknown>;
  chargedProjectId: number | null;
  transaction: Transaction;
}) => {
  const { binding, transaction, chargedProjectId } = args;
  const charged = await chargeWithinTransaction({
    ledgerId: binding.ledgerId,
    from: binding.payerKey,
    to: binding.toKey,
    cost: args.cost,
    externalRef: args.externalRef,
    description: args.description,
    metadata: args.metadata,
    transaction,
  });
  if (!charged.created) return charged;
  log(
    'chargeBinding: binding=%s external_ref=%s amount=%s',
    binding.publicId,
    args.externalRef,
    charged.amount.toString()
  );
  const crossing = await recordMonthlyCharge({
    bindingId: binding.id,
    amount: charged.amount,
    transaction,
  });
  const events = crossings({ binding, ...charged });
  if (crossing) {
    await emitMonthlyLimitExceeded({
      binding,
      crossing,
      scale: charged.payer.scale,
      chargedProjectId,
      transaction,
    });
  }
  for (const type of events) {
    await emitBalanceEvent({
      type,
      binding,
      floor: charged.payer,
      chargedProjectId,
      transaction,
    });
  }
  return charged;
};

const chargeInSavepoint = async (args: {
  event: UsageEventRow;
  projectId: number;
  savepoint: Transaction;
}): Promise<void> => {
  const { event, projectId, savepoint: transaction } = args;
  const binding = await findProjectSpendBinding({ projectId, transaction });
  if (!binding) return;
  if (!(await isCharged({ binding, event, transaction }))) return;
  const project = await db.Project.findByPk(projectId, {
    attributes: ['publicId'],
    transaction,
  });
  await chargeBinding({
    binding,
    cost: String(event.costUsd),
    externalRef: event.publicId,
    description: `${event.meterType} ${event.model}`,
    metadata: {
      project_id: project?.publicId ?? null,
      provider_id: event.aiProviderPublicId,
      source: event.source ?? event.meterType,
      usage_event_id: event.publicId,
    },
    chargedProjectId: projectId,
    transaction,
  });
};

const chargeWithinSavepoint = async (args: {
  event: UsageEventRow;
  projectId: number;
  outer: Transaction;
}): Promise<void> => {
  await db.sequelize.transaction(
    { transaction: args.outer },
    async (savepoint) => {
      await chargeInSavepoint({
        event: args.event,
        projectId: args.projectId,
        savepoint,
      });
    }
  );
};

/**
 * Charges a usage event its organization's binding pays for, in the
 * transaction that writes the event, inside a savepoint: a charge that fails
 * (a frozen or missing payer) is reported and never loses the event. The
 * event's id is the transfer's `external_ref`, so the charge is written once.
 * A project moved or deleted later moves no spend.
 */
export const chargeUsageEvent = async (args: {
  event: UsageEventRow;
  subject: CallSubject;
  transaction: Transaction;
}): Promise<void> => {
  const { event } = args;
  if (event.costUsd === null || Number(event.costUsd) <= 0) return;
  await chargeWithinSavepoint({
    event,
    projectId: args.subject.projectId,
    outer: args.transaction,
  }).catch((error: unknown) => {
    // `console.error`, not `debug`, which is off in production: the spend
    // happened, and the log is the only record the charge is missing.
    // eslint-disable-next-line no-console
    console.error(
      `chargeUsageEvent: usage event ${event.publicId} not charged`,
      loggableError(error)
    );
  });
};

/** Whether a payer at `floor` refuses new spend under `refuseAt`. */
export const unpayable = (args: {
  refuseAt: string;
  floor: AccountFloor;
}): boolean => {
  const { balance, minBalance } = args.floor;
  if (args.floor.frozen) return true;
  if (balance === null || minBalance === null) return false;
  return args.refuseAt === 'below_floor'
    ? balance < minBalance
    : balance <= minBalance;
};

const refusal = (floor: AccountFloor | null): DomainError => {
  const registered = organizationQuotaRefusal({ metric: 'wallet' });
  return spendRefusal({
    code: 'SPEND_UNPAYABLE',
    message: "The organization's spend binding cannot pay for new spend.",
    meta: {
      ...registered?.meta,
      balance: floor && formatFloorAmount({ floor, minor: floor.balance }),
      min_balance:
        floor && formatFloorAmount({ floor, minor: floor.minBalance }),
    },
    options: relayedRefusal(registered),
  });
};

/** Refuses new spend `binding` cannot pay, whatever the spend is. */
export const assertBindingPayable = async (args: {
  binding: SpendBindingRow;
  chargedProjectId: number | null;
}): Promise<void> => {
  const { binding } = args;
  await assertWithinMonthlyLimit({ binding });
  const floor = await readAccountFloor({
    ledgerId: binding.ledgerId,
    key: binding.payerKey,
  });
  if (floor && !unpayable({ refuseAt: binding.refuseAt, floor })) return;
  log('assertBindingPayable: refused binding=%s', binding.publicId);
  await emitBalanceEvent({
    type: 'spend_bindings.refused',
    binding,
    floor,
    chargedProjectId: args.chargedProjectId,
    transaction: null,
  });
  throw refusal(floor);
};

/**
 * Refuses `spend` by `subject` when its organization's binding charges it
 * and cannot pay: the payer is at its floor (`at_floor`) or below it
 * (`below_floor`), frozen, or gone. An unfrozen payer with no floor never
 * refuses. Work already running is never stopped: only what starts after the
 * balance reaches the floor is refused.
 */
export const assertSpendPayable = async (args: {
  subject: CallSubject;
  spend: SpendSubject;
}): Promise<void> => {
  const { projectId } = args.subject;
  const binding = await findProjectSpendBinding({ projectId });
  if (!binding) return;
  if (!(await chargesSubject({ binding, subject: args.spend }))) return;
  await assertBindingPayable({ binding, chargedProjectId: projectId });
};
