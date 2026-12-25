import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import { findAccountRow, readAccountKey } from './ledgerAccounts';
import { formatLedgerAmount, parseLedgerDecimal } from './ledgerAmounts';
import { type LedgerRow, ledgers } from './ledgers';
import { paginatedList } from './pagination';
import { makeResourceAccessor } from './resourceAccessor';
import {
  mapMonthlyLimit,
  readMonthlyLimit,
  readMonthlyLimitMode,
  readMonthlyLimitUpdates,
} from './spendBindingMonthlyLimit';
import { rowSrn } from './srnNames';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:spend-bindings');

export const SPEND_BINDING_REFUSE_AT = ['at_floor', 'below_floor'] as const;

export type SpendBindingRefuseAt = (typeof SPEND_BINDING_REFUSE_AT)[number];

/** The unit a binding's ledger counts: the meter prices in US dollars. */
const BINDING_UNIT = 'USD';

export type SpendBindingRow = InstanceType<typeof db.SpendBinding> & {
  project?: InstanceType<typeof db.Project>;
  organization?: InstanceType<typeof db.Organization>;
};

const bindingIncludes = () => {
  return [
    { model: db.Project, as: 'project' },
    { model: db.Organization, as: 'organization' },
  ];
};

const spendBindings = makeResourceAccessor<SpendBindingRow>({
  model: () => {
    return db.SpendBinding;
  },
  includes: bindingIncludes,
  label: 'Spend binding',
});

export type MappedSpendBinding = {
  id: string;
  srn: string;
  project_id: string | undefined;
  payer: { ledger_id: string; key: string };
  pays_for: { type: 'organization'; id: string | undefined };
  to: string;
  charges: {
    provider_system_tags: Record<string, string[]>;
    embeddings: boolean;
  };
  refuse_at: string;
  low_balance: string | null;
  monthly_limit: string | null;
  monthly_limit_mode: string;
  monthly_charged: string;
  description: string | null;
  created_at: Date;
  updated_at: Date;
};

const bindingLedger = (row: SpendBindingRow): Promise<LedgerRow> => {
  return ledgers.reload({ id: row.ledgerId });
};

const mapSpendBinding = async (
  row: SpendBindingRow
): Promise<MappedSpendBinding> => {
  const ledger = await bindingLedger(row);
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'spend_binding', row }),
    project_id: row.project?.publicId,
    payer: { ledger_id: ledger.publicId, key: row.payerKey },
    pays_for: { type: 'organization', id: row.organization?.publicId },
    to: row.toKey,
    charges: {
      provider_system_tags: row.chargesProviderSystemTags,
      embeddings: row.chargesEmbeddings,
    },
    refuse_at: row.refuseAt,
    low_balance:
      row.lowBalance === null
        ? null
        : formatLedgerAmount({ minor: row.lowBalance, scale: ledger.scale }),
    ...mapMonthlyLimit({ binding: row, scale: ledger.scale }),
    description: row.description ?? null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

const refuse = (field: string, message: string): never => {
  throw new DomainError('VALIDATION_FAILED', `${field} ${message}`, {
    field,
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/** Each key names the values that mark a provider billed to the binding. */
const readProviderSystemTags = (
  value: unknown
): Record<string, string[]> | undefined => {
  if (value === undefined) return undefined;
  const field = 'charges.provider_system_tags';
  if (!isRecord(value)) return refuse(field, 'must be an object.');
  for (const [key, values] of Object.entries(value)) {
    const valid =
      Array.isArray(values) &&
      values.length > 0 &&
      values.every((item) => {
        return typeof item === 'string';
      });
    if (!valid) {
      return refuse(`${field}.${key}`, 'must be a non-empty array of strings.');
    }
  }
  return value as Record<string, string[]>;
};

export const readRefuseAt = (
  value: unknown
): SpendBindingRefuseAt | undefined => {
  if (value === undefined) return undefined;
  const known = SPEND_BINDING_REFUSE_AT.find((item) => {
    return item === value;
  });
  if (!known) {
    return refuse(
      'refuse_at',
      `must be one of ${SPEND_BINDING_REFUSE_AT.join(', ')}.`
    );
  }
  return known;
};

const readLowBalance = (args: {
  value: unknown;
  ledger: LedgerRow;
}): string | null | undefined => {
  if (args.value === undefined || args.value === null) return args.value;
  return parseLedgerDecimal({
    value: args.value,
    scale: args.ledger.scale,
    field: 'low_balance',
  }).toString();
};

/** `key`, an account of `ledger`; refused naming `field` otherwise. */
export const assertBindingAccount = async (args: {
  ledger: LedgerRow;
  key: string;
  field: string;
}): Promise<string> => {
  let key: string;
  try {
    key = readAccountKey(args.key);
  } catch {
    return refuse(args.field, 'must be an account key.');
  }
  if (!(await findAccountRow({ ledger: args.ledger, key }))) {
    return refuse(
      args.field,
      `names no account of ledger ${args.ledger.publicId}.`
    );
  }
  return key;
};

const withConflict = async <T>(write: () => Promise<T>): Promise<T> => {
  try {
    return await write();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    throw new DomainError(
      'SPEND_BINDING_CONFLICT',
      'The organization already has a spend binding.'
    );
  }
};

export type SpendBindingCharges = {
  provider_system_tags?: unknown;
  embeddings?: unknown;
};

const readEmbeddings = (value: unknown): boolean | undefined => {
  if (value === undefined || typeof value === 'boolean') return value;
  return refuse('charges.embeddings', 'must be a boolean.');
};

export const createSpendBinding = async (args: {
  payer: { ledgerId: string; key: string };
  paysFor: { type: string; id: string };
  to: string;
  charges?: SpendBindingCharges;
  refuseAt?: unknown;
  lowBalance?: unknown;
  monthlyLimit?: unknown;
  monthlyLimitMode?: unknown;
  description?: string | null;
}): Promise<MappedSpendBinding> => {
  log(
    'createSpendBinding: ledger=%s organization=%s',
    args.payer.ledgerId,
    args.paysFor.id
  );
  if (args.paysFor.type !== 'organization') {
    refuse('pays_for.type', "must be 'organization'.");
  }
  const ledger = await ledgers.findByPublicId({ id: args.payer.ledgerId });
  if (!ledger) return refuse('payer.ledger_id', 'names no ledger.');
  if (ledger.unit.toUpperCase() !== BINDING_UNIT) {
    refuse(
      'payer.ledger_id',
      `must name a ledger whose unit is ${BINDING_UNIT}.`
    );
  }
  const payerKey = await assertBindingAccount({
    ledger,
    key: args.payer.key,
    field: 'payer.key',
  });
  const toKey = await assertBindingAccount({
    ledger,
    key: args.to,
    field: 'to',
  });
  if (payerKey === toKey) refuse('to', 'must differ from payer.key.');
  const organization = await db.Organization.findOne({
    where: { publicId: args.paysFor.id },
    attributes: ['id'],
  });
  if (!organization) return refuse('pays_for.id', 'names no organization.');
  const row = await withConflict(() => {
    return db.SpendBinding.create({
      projectId: ledger.projectId,
      ledgerId: ledger.id,
      payerKey,
      toKey,
      organizationId: organization.id,
      chargesProviderSystemTags:
        readProviderSystemTags(args.charges?.provider_system_tags) ?? {},
      chargesEmbeddings: readEmbeddings(args.charges?.embeddings) ?? true,
      refuseAt: readRefuseAt(args.refuseAt) ?? 'at_floor',
      lowBalance: readLowBalance({ value: args.lowBalance, ledger }) ?? null,
      monthlyLimit:
        readMonthlyLimit({ value: args.monthlyLimit, scale: ledger.scale }) ??
        null,
      monthlyLimitMode:
        readMonthlyLimitMode(args.monthlyLimitMode) ?? 'enforce',
      description: args.description ?? null,
    });
  });
  log('createSpendBinding: created id=%s', row.publicId);
  return mapSpendBinding(await spendBindings.reload(row));
};

export const getSpendBindingRow = async (
  id: string,
  options?: { transaction?: Transaction }
): Promise<SpendBindingRow> => {
  const row = await db.SpendBinding.findOne({
    where: { publicId: id },
    include: bindingIncludes(),
    transaction: options?.transaction,
  });
  if (!row) throw notFound({ noun: 'Spend binding', id });
  return row as SpendBindingRow;
};

export const getSpendBinding = async (args: {
  id: string;
  transaction?: Transaction;
}): Promise<MappedSpendBinding> => {
  return mapSpendBinding(await getSpendBindingRow(args.id, args));
};

export const listSpendBindings = async (args: {
  organizationPublicId?: string;
  limit?: number;
  cursor?: string;
}) => {
  const where: Record<string, unknown> = {};
  if (args.organizationPublicId !== undefined) {
    const organization = await db.Organization.findOne({
      where: { publicId: args.organizationPublicId },
      attributes: ['id'],
    });
    where.organizationId = organization?.id ?? -1;
  }
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { organizationPublicId: args.organizationPublicId },
    where,
    order: [['createdAt', 'ASC']],
    model: db.SpendBinding,
    query: ({ where: pageWhere, limit, order }) => {
      return db.SpendBinding.findAll({
        where: pageWhere,
        include: bindingIncludes(),
        order,
        limit,
      }) as Promise<SpendBindingRow[]>;
    },
    map: mapSpendBinding,
  });
};

/** `payer` and `pays_for` are not among the fields: a binding pays for one organization from one account. */
export const updateSpendBinding = async (args: {
  id: string;
  to?: string;
  charges?: SpendBindingCharges;
  refuseAt?: unknown;
  lowBalance?: unknown;
  monthlyLimit?: unknown;
  monthlyLimitMode?: unknown;
  description?: string | null;
}): Promise<MappedSpendBinding> => {
  log('updateSpendBinding: id=%s', args.id);
  const row = await getSpendBindingRow(args.id);
  const ledger = await bindingLedger(row);
  const updates: Record<string, unknown> = {};
  if (args.to !== undefined) {
    updates.toKey = await assertBindingAccount({
      ledger,
      key: args.to,
      field: 'to',
    });
    if (updates.toKey === row.payerKey)
      refuse('to', 'must differ from payer.key.');
  }
  const tags = readProviderSystemTags(args.charges?.provider_system_tags);
  if (tags !== undefined) updates.chargesProviderSystemTags = tags;
  const embeddings = readEmbeddings(args.charges?.embeddings);
  if (embeddings !== undefined) updates.chargesEmbeddings = embeddings;
  const refuseAt = readRefuseAt(args.refuseAt);
  if (refuseAt !== undefined) updates.refuseAt = refuseAt;
  const lowBalance = readLowBalance({ value: args.lowBalance, ledger });
  if (lowBalance !== undefined) updates.lowBalance = lowBalance;
  Object.assign(
    updates,
    readMonthlyLimitUpdates({
      monthlyLimit: args.monthlyLimit,
      monthlyLimitMode: args.monthlyLimitMode,
      scale: ledger.scale,
    })
  );
  if (args.description !== undefined) updates.description = args.description;
  await row.update(updates);
  return mapSpendBinding(await spendBindings.reload(row));
};

export const deleteSpendBinding = async (args: {
  id: string;
}): Promise<void> => {
  log('deleteSpendBinding: id=%s', args.id);
  const row = await getSpendBindingRow(args.id);
  await row.destroy();
};

/** The binding that pays for the organization `projectId` belongs to, if any. */
export const findProjectSpendBinding = async (args: {
  projectId: number;
  transaction?: Transaction;
}): Promise<SpendBindingRow | null> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['organizationId'],
    transaction: args.transaction,
  });
  if (project?.organizationId == null) return null;
  return db.SpendBinding.findOne({
    where: { organizationId: project.organizationId },
    transaction: args.transaction,
  });
};
