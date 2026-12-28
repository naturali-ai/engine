import createDebug from 'debug';

import { db } from '../db';
import {
  DomainError,
  organizationQuotaRefusal,
  relayedRefusal,
} from '../errors';
import type { Transaction } from './dbTransaction';
import { formatLedgerAmount, parseLedgerDecimal } from './ledgerAmounts';
import { ledgers } from './ledgers';
import { spendRefusal } from './stepRefusal';

const log = createDebug('naturali-engine:spend-bindings');

/**
 * A spend binding's monthly limit: what it charged in the current UTC
 * calendar month, counted on the binding in the charge's transaction, against
 * the limit read before each call it charges.
 */

export const MONTHLY_LIMIT_MODES = ['enforce', 'monitor'] as const;

export type MonthlyLimitMode = (typeof MONTHLY_LIMIT_MODES)[number];

type LimitedBinding = {
  publicId: string;
  monthlyLimit: string | null;
  monthlyLimitMode: string;
  monthlyCharged: string;
  monthlyChargedMonth: string | null;
};

const refuse = (field: string, message: string): never => {
  throw new DomainError('VALIDATION_FAILED', `${field} ${message}`, {
    field,
  });
};

/** The UTC calendar month of `at`, as `YYYY-MM`. */
const utcMonth = (at: Date = new Date()): string => {
  return at.toISOString().slice(0, 7);
};

export const readMonthlyLimitMode = (
  value: unknown
): MonthlyLimitMode | undefined => {
  if (value === undefined) return undefined;
  const known = MONTHLY_LIMIT_MODES.find((item) => {
    return item === value;
  });
  if (!known) {
    return refuse(
      'monthly_limit_mode',
      `must be one of ${MONTHLY_LIMIT_MODES.join(', ')}.`
    );
  }
  return known;
};

/** A non-negative decimal in `scale` places, as minor units; `null` clears it. */
export const readMonthlyLimit = (args: {
  value: unknown;
  scale: number;
}): string | null | undefined => {
  if (args.value === undefined || args.value === null) return args.value;
  const minor = parseLedgerDecimal({
    value: args.value,
    scale: args.scale,
    field: 'monthly_limit',
  });
  if (minor < 0n) return refuse('monthly_limit', 'must not be negative.');
  return minor.toString();
};

/** The monthly fields an update names, read; an absent one is left out. */
export const readMonthlyLimitUpdates = (args: {
  monthlyLimit?: unknown;
  monthlyLimitMode?: unknown;
  scale: number;
}): { monthlyLimit?: string | null; monthlyLimitMode?: MonthlyLimitMode } => {
  const monthlyLimit = readMonthlyLimit({
    value: args.monthlyLimit,
    scale: args.scale,
  });
  const monthlyLimitMode = readMonthlyLimitMode(args.monthlyLimitMode);
  return {
    ...(monthlyLimit !== undefined && { monthlyLimit }),
    ...(monthlyLimitMode !== undefined && { monthlyLimitMode }),
  };
};

/** Minor units the binding charged in the current UTC month. */
export const chargedThisMonth = (binding: LimitedBinding): bigint => {
  return binding.monthlyChargedMonth === utcMonth()
    ? BigInt(binding.monthlyCharged)
    : 0n;
};

/** The binding's monthly fields as the wire carries them. */
export const mapMonthlyLimit = (args: {
  binding: LimitedBinding;
  scale: number;
}) => {
  const { binding, scale } = args;
  return {
    monthly_limit:
      binding.monthlyLimit === null
        ? null
        : formatLedgerAmount({ minor: binding.monthlyLimit, scale }),
    monthly_limit_mode: binding.monthlyLimitMode,
    monthly_charged: formatLedgerAmount({
      minor: chargedThisMonth(binding),
      scale,
    }),
  };
};

export type MonthlyLimitCrossing = { used: bigint; limit: bigint };

/**
 * Adds `amount` to the binding's count for the current UTC month, restarting
 * it in a new month. Answers the crossing when the count reaches the limit for
 * the first time this month, marking the month reported in the same write.
 */
export const recordMonthlyCharge = async (args: {
  bindingId: number;
  amount: bigint;
  transaction: Transaction;
}): Promise<MonthlyLimitCrossing | null> => {
  const month = utcMonth();
  log('recordMonthlyCharge: binding=%d month=%s', args.bindingId, month);
  const [rows] = await db.sequelize.query(
    `WITH counted AS (
       SELECT id, monthly_limit, monthly_limit_reported_month,
              CASE WHEN monthly_charged_month = :month
                   THEN monthly_charged + CAST(:amount AS BIGINT)
                   ELSE CAST(:amount AS BIGINT) END AS charged
         FROM spend_bindings WHERE id = :id FOR UPDATE
     )
     UPDATE spend_bindings AS binding
        SET monthly_charged = counted.charged,
            monthly_charged_month = :month,
            monthly_limit_reported_month = CASE
              WHEN counted.monthly_limit IS NOT NULL
               AND counted.charged >= counted.monthly_limit
              THEN :month ELSE counted.monthly_limit_reported_month END
       FROM counted
      WHERE binding.id = counted.id
  RETURNING counted.charged AS monthly_charged,
            counted.monthly_limit,
            (counted.monthly_limit IS NOT NULL
             AND counted.charged >= counted.monthly_limit
             AND counted.monthly_limit_reported_month IS DISTINCT FROM :month)
              AS crossed`,
    {
      replacements: {
        id: args.bindingId,
        amount: args.amount.toString(),
        month,
      },
      transaction: args.transaction,
    }
  );
  // The binding is the charge's, read in its transaction: one row returns.
  const [row] = rows as Array<{
    monthly_charged: string;
    monthly_limit: string | null;
    crossed: boolean;
  }>;
  if (!row?.crossed || row.monthly_limit === null) return null;
  return {
    used: BigInt(row.monthly_charged),
    limit: BigInt(row.monthly_limit),
  };
};

/**
 * Refuses a call the binding charges once an `enforce` binding's charges this
 * month reach its limit, with the refusal the deployment registers under
 * `organization_spend_limit_refusal`, else `SPEND_LIMIT_REACHED`.
 */
export const assertWithinMonthlyLimit = async (args: {
  binding: LimitedBinding & { ledgerId: number };
}): Promise<void> => {
  const { binding } = args;
  if (binding.monthlyLimit === null) return;
  if (binding.monthlyLimitMode !== 'enforce') return;
  const used = chargedThisMonth(binding);
  if (used < BigInt(binding.monthlyLimit)) return;
  log('assertWithinMonthlyLimit: refused binding=%s', binding.publicId);
  const { scale } = await ledgers.reload({ id: binding.ledgerId });
  const registered = organizationQuotaRefusal({ metric: 'spend_limit' });
  throw spendRefusal({
    code: 'SPEND_LIMIT_REACHED',
    message: "The organization's spend binding reached its monthly limit.",
    meta: {
      ...registered?.meta,
      used: formatLedgerAmount({ minor: used, scale }),
      limit: formatLedgerAmount({ minor: binding.monthlyLimit, scale }),
    },
    options: relayedRefusal(registered),
  });
};
