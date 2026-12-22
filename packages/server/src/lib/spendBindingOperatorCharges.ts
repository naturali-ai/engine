import createDebug from 'debug';

import { db } from '../db';
import { formatLedgerAmount, parseTransferAmount } from './ledgerAmounts';
import { ledgers } from './ledgers';
import { assertBindingPayable, chargeBinding } from './spendBindingCharges';
import { getSpendBinding, getSpendBindingRow } from './spendBindings';

const log = createDebug('naturali-engine:spend-bindings');

/** A charge as the wire carries it, decimals in the ledger's scale. */
type SpendBindingCharge = {
  external_ref: string;
  amount: string;
  balance: string | null;
  monthly_charged: string;
};

/** What `assertSpendPayable` answers, for spend the operator meters itself. */
export const checkSpendBinding = async (args: {
  id: string;
}): Promise<void> => {
  log('checkSpendBinding: id=%s', args.id);
  await assertBindingPayable({
    binding: await getSpendBindingRow(args.id),
    chargedProjectId: null,
  });
};

/**
 * Charges spend the operator metered itself, below the floor included, once
 * per `externalRef`. A charge that cannot be written throws, for the operator
 * to send again.
 */
export const chargeSpendBinding = async (args: {
  id: string;
  amount: unknown;
  externalRef: string;
  description?: string;
  metadata?: Record<string, unknown>;
}): Promise<{ created: boolean; charge: SpendBindingCharge }> => {
  log('chargeSpendBinding: id=%s external_ref=%s', args.id, args.externalRef);
  const binding = await getSpendBindingRow(args.id);
  const { scale } = await ledgers.reload({ id: binding.ledgerId });
  const amount = parseTransferAmount({ value: args.amount, scale });
  const charged = await db.sequelize.transaction((transaction) => {
    return chargeBinding({
      binding,
      cost: formatLedgerAmount({ minor: amount, scale }),
      externalRef: args.externalRef,
      description: args.description ?? 'operator charge',
      metadata: args.metadata ?? {},
      chargedProjectId: null,
      transaction,
      outer: transaction,
    });
  });
  const { monthly_charged } = await getSpendBinding({ id: args.id });
  return {
    created: charged.created,
    charge: {
      external_ref: args.externalRef,
      amount: formatLedgerAmount({ minor: charged.amount, scale }),
      balance:
        charged.payer.balance === null
          ? null
          : formatLedgerAmount({ minor: charged.payer.balance, scale }),
      monthly_charged,
    },
  };
};
