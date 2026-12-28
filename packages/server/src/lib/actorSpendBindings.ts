import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import { type LedgerRow, ledgers } from './ledgers';
import { paginatedList } from './pagination';
import { projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { assertBindingAccount, readRefuseAt } from './spendBindings';
import { rowSrn } from './srnNames';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:actor-spend-bindings');

/** The account each actor pays from: `actor:` and the actor's id. */
export const ACTOR_PAYER_KEY_PATTERN = 'actor:{actor_id}';

/** The keys end users pay from, by who pays; no binding credits one. */
const PAYER_KEY_PREFIX = { actor: 'actor:', actor_group: 'actor_group:' };

export type EndUserPayer = {
  type: keyof typeof PAYER_KEY_PREFIX;
  publicId: string;
  accountKey: string;
};

export const endUserPayer = (
  args: Pick<EndUserPayer, 'type' | 'publicId'>
): EndUserPayer => {
  return {
    type: args.type,
    publicId: args.publicId,
    accountKey: `${PAYER_KEY_PREFIX[args.type]}${args.publicId}`,
  };
};

const isPayerKey = (key: string): boolean => {
  return Object.values(PAYER_KEY_PREFIX).some((prefix) => {
    return key.startsWith(prefix);
  });
};

export type ActorSpendBindingRow = InstanceType<typeof db.ActorSpendBinding> & {
  project: InstanceType<typeof db.Project>;
};

const bindingIncludes = () => {
  return [{ model: db.Project, as: 'project' }];
};

export const actorSpendBindings = makeResourceAccessor<ActorSpendBindingRow>({
  model: () => {
    return db.ActorSpendBinding;
  },
  includes: bindingIncludes,
  label: 'Actor spend binding',
});

export type MappedActorSpendBinding = {
  id: string;
  srn: string;
  project_id: string;
  payer: { ledger_id: string; key: string };
  to: string;
  units_per_usd: string;
  refuse_at: string;
  description: string | null;
  created_at: Date;
  updated_at: Date;
};

const mapActorSpendBinding = async (
  row: ActorSpendBindingRow
): Promise<MappedActorSpendBinding> => {
  const ledger = await ledgers.reload({ id: row.ledgerId });
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'actor_spend_binding', row }),
    project_id: row.project.publicId,
    payer: { ledger_id: ledger.publicId, key: ACTOR_PAYER_KEY_PATTERN },
    to: row.toKey,
    units_per_usd: String(row.unitsPerUsd),
    refuse_at: row.refuseAt,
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

const POSITIVE_DECIMAL = /^(0|[1-9][0-9]{0,17})(?:\.([0-9]{1,18}))?$/;

/** A decimal string above zero, at most 18 digits each side of the point. */
const readUnitsPerUsd = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  const valid =
    typeof value === 'string' &&
    POSITIVE_DECIMAL.test(value) &&
    /[1-9]/.test(value);
  if (!valid) {
    return refuse(
      'units_per_usd',
      'must be a decimal string above zero, such as "1000".'
    );
  }
  return value;
};

/** A binding pays from its own project's ledger. */
const projectLedger = async (args: {
  projectId: number;
  ledgerId: string;
}): Promise<LedgerRow> => {
  const ledger = await ledgers.findByPublicId({
    id: args.ledgerId,
    projectIds: [args.projectId],
  });
  if (!ledger)
    return refuse('payer.ledger_id', 'names no ledger of the project.');
  return ledger;
};

/** `to`, an account of `ledger` no actor and no actor group pays from. */
const readToKey = async (args: {
  ledger: LedgerRow;
  to: string;
}): Promise<string> => {
  if (isPayerKey(args.to)) {
    return refuse('to', "must not be an actor's or an actor group's account.");
  }
  return assertBindingAccount({
    ledger: args.ledger,
    key: args.to,
    field: 'to',
  });
};

const withConflict = async <T>(write: () => Promise<T>): Promise<T> => {
  try {
    return await write();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    throw new DomainError(
      'ACTOR_SPEND_BINDING_CONFLICT',
      'The project already has an actor spend binding.'
    );
  }
};

export const createActorSpendBinding = async (args: {
  projectId: number;
  ledgerId: string;
  to: string;
  unitsPerUsd: unknown;
  refuseAt?: unknown;
  description?: string | null;
}): Promise<MappedActorSpendBinding> => {
  log(
    'createActorSpendBinding: projectId=%d ledger=%s',
    args.projectId,
    args.ledgerId
  );
  const ledger = await projectLedger(args);
  const toKey = await readToKey({ ledger, to: args.to });
  const unitsPerUsd = readUnitsPerUsd(args.unitsPerUsd);
  if (unitsPerUsd === undefined) return refuse('units_per_usd', 'is required.');
  const row = await withConflict(() => {
    return db.ActorSpendBinding.create({
      projectId: args.projectId,
      ledgerId: ledger.id,
      toKey,
      unitsPerUsd,
      refuseAt: readRefuseAt(args.refuseAt) ?? 'at_floor',
      description: args.description ?? null,
    });
  });
  log('createActorSpendBinding: created id=%s', row.publicId);
  return mapActorSpendBinding(await actorSpendBindings.reload(row));
};

export const getActorSpendBinding = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<MappedActorSpendBinding> => {
  return mapActorSpendBinding(await actorSpendBindings.getByPublicId(args));
};

export const listActorSpendBindings = async (args: {
  projectIds?: number[];
  limit?: number;
  cursor?: string;
}) => {
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds: args.projectIds },
    where: projectScopeWhere({ projectIds: args.projectIds }),
    order: [['createdAt', 'ASC']],
    model: db.ActorSpendBinding,
    query: ({ where, limit, order }) => {
      return db.ActorSpendBinding.findAll({
        where,
        include: bindingIncludes(),
        order,
        limit,
      }) as Promise<ActorSpendBindingRow[]>;
    },
    map: mapActorSpendBinding,
  });
};

/** `payer` is not among the fields: every payer's account lives in its ledger. */
export const updateActorSpendBinding = async (args: {
  id: string;
  projectIds?: number[];
  to?: string;
  unitsPerUsd?: unknown;
  refuseAt?: unknown;
  description?: string | null;
}): Promise<MappedActorSpendBinding> => {
  log('updateActorSpendBinding: id=%s', args.id);
  const row = await actorSpendBindings.getByPublicId(args);
  const updates: Record<string, unknown> = {};
  if (args.to !== undefined) {
    const ledger = await ledgers.reload({ id: row.ledgerId });
    updates.toKey = await readToKey({ ledger, to: args.to });
  }
  const unitsPerUsd = readUnitsPerUsd(args.unitsPerUsd);
  if (unitsPerUsd !== undefined) updates.unitsPerUsd = unitsPerUsd;
  const refuseAt = readRefuseAt(args.refuseAt);
  if (refuseAt !== undefined) updates.refuseAt = refuseAt;
  if (args.description !== undefined) updates.description = args.description;
  await row.update(updates);
  return mapActorSpendBinding(await actorSpendBindings.reload(row));
};

export const deleteActorSpendBinding = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<void> => {
  log('deleteActorSpendBinding: id=%s', args.id);
  const row = await actorSpendBindings.getByPublicId(args);
  await row.destroy();
};

/** The binding that charges the actors of `projectId`, if any. */
export const findActorSpendBinding = (args: {
  projectId: number;
  transaction?: Transaction;
}): Promise<InstanceType<typeof db.ActorSpendBinding> | null> => {
  return db.ActorSpendBinding.findOne({
    where: { projectId: args.projectId },
    transaction: args.transaction,
  });
};
