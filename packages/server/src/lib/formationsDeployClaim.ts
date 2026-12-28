import createDebug from 'debug';
import { db } from 'src/db';

import { DomainError, notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import { findFormationResources } from './formationsResources';
import { buildFormationError } from './formationsTypes';
import { durationFromEnv, holdLease } from './leases';
import { loggableError } from './loggableError';

const log = createDebug('naturali-engine:formationsDeployClaim');

type FormationRow = InstanceType<(typeof db)['Formation']>;
type OperationRow = InstanceType<(typeof db)['FormationOperation']>;
type ResourceRow = InstanceType<(typeof db)['FormationResource']>;

/** The statuses a deploy or delete holds while it runs; another waits them out. */
const IN_FLIGHT_STATUSES = ['creating', 'updating', 'deleting'];

/** The status each claimed operation holds the formation in. */
const CLAIMED_STATUS = { update: 'updating', delete: 'deleting' } as const;

type ClaimedOperationType = keyof typeof CLAIMED_STATUS;

/**
 * How long a running operation counts as live unrenewed. Its `updatedAt` is
 * the lease: the deploying process rewrites it three times per period, so a
 * row older than this was left by a process that died.
 */
export const formationDeployLeaseTtlMs = (): number => {
  return durationFromEnv({
    name: 'FORMATION_DEPLOY_LEASE_TTL_MS',
    fallbackMs: 120_000,
  });
};

const leaseCutoff = (): Date => {
  return new Date(Date.now() - formationDeployLeaseTtlMs());
};

const openOperation = (args: {
  formationId: number;
  operationType: 'create' | ClaimedOperationType;
  transaction: Transaction;
}): Promise<OperationRow> => {
  return db.FormationOperation.create(
    {
      formationId: args.formationId,
      operationType: args.operationType,
      status: 'running',
      events: null,
      plan: null,
      error: null,
    },
    { transaction: args.transaction }
  );
};

/**
 * Creates the formation in `creating` with the operation that deploys it, in
 * one transaction, so no claim ever sees the status without its operation.
 */
export const openFormationCreate = async (args: {
  values: Pick<
    FormationRow,
    'projectId' | 'name' | 'template' | 'outputs' | 'metadata'
  >;
}): Promise<{ formation: FormationRow; operation: OperationRow }> => {
  return db.sequelize.transaction(async (transaction) => {
    const formation = await db.Formation.create(
      { ...args.values, status: 'creating' },
      { transaction }
    );
    const operation = await openOperation({
      formationId: formation.id as number,
      operationType: 'create',
      transaction,
    });
    return { formation, operation };
  });
};

/** Fails the running operations whose lease lapsed; whether a live one is left. */
const settleDeadOperations = async (args: {
  formationId: number;
  transaction: Transaction;
}): Promise<boolean> => {
  const cutoff = leaseCutoff();
  const running = await db.FormationOperation.findAll({
    where: { formationId: args.formationId, status: 'running' },
    transaction: args.transaction,
  });
  const dead = running.filter((operation) => {
    return operation.updatedAt <= cutoff;
  });
  for (const operation of dead) {
    await operation.update(
      {
        status: 'failed',
        error: buildFormationError({
          code: 'FORMATION_DEPLOY_INTERRUPTED',
          message:
            'The process running this deploy stopped before it settled; the next deploy took the formation over.',
        }),
      },
      { transaction: args.transaction }
    );
  }
  return dead.length < running.length;
};

const takeClaim = async (args: {
  formation: FormationRow;
  operationType: ClaimedOperationType;
}): Promise<{ operation: OperationRow; priorStatus: string }> => {
  const { formation, operationType } = args;
  const formationId = formation.id as number;
  return db.sequelize.transaction(async (transaction) => {
    const locked = await db.Formation.findByPk(formationId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!locked || locked.status === 'deleted') {
      throw notFound({ noun: 'Formation', id: formation.publicId });
    }
    const held = await settleDeadOperations({ formationId, transaction });
    if (held && IN_FLIGHT_STATUSES.includes(locked.status)) {
      throw new DomainError(
        'FORMATION_DEPLOY_IN_PROGRESS',
        `Formation '${formation.publicId}' is ${locked.status}; wait for that deploy to settle.`,
        { status: locked.status }
      );
    }
    const priorStatus = locked.status;
    await locked.update(
      { status: CLAIMED_STATUS[operationType] },
      { transaction }
    );
    const operation = await openOperation({
      formationId,
      operationType,
      transaction,
    });
    return { operation, priorStatus };
  });
};

/** Undoes `takeClaim`, so a refusal before the deploy leaves no trace. */
const releaseClaim = async (args: {
  formation: FormationRow;
  operation: OperationRow;
  operationType: ClaimedOperationType;
  priorStatus: string;
}): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    await args.operation.destroy({ transaction });
    await db.Formation.update(
      { status: args.priorStatus },
      {
        where: {
          id: args.formation.id as number,
          status: CLAIMED_STATUS[args.operationType],
        },
        transaction,
      }
    );
  });
  await args.formation.reload();
};

/**
 * Claims the formation for an update or delete, then reads its resources and
 * runs `prepare` on them under the claim, so no other deploy changes them in
 * between. A live deploy holding it is `409 FORMATION_DEPLOY_IN_PROGRESS`; a
 * status no live operation stands behind was left by a process that died: its
 * operations fail and the claim proceeds. A throw from `prepare` gives the
 * claim back. The formation row lock serializes concurrent claims.
 */
export const claimFormationDeploy = async <T>(args: {
  formation: FormationRow;
  operationType: ClaimedOperationType;
  prepare: (existingResources: ResourceRow[]) => Promise<T>;
}): Promise<{
  operation: OperationRow;
  existingResources: ResourceRow[];
  prepared: T;
}> => {
  const { formation, operationType } = args;
  const { operation, priorStatus } = await takeClaim({
    formation,
    operationType,
  });
  await formation.reload();
  log(
    'claimFormationDeploy: formationId=%s operationId=%s type=%s',
    formation.publicId,
    operation.publicId,
    operationType
  );
  try {
    const existingResources = await findFormationResources({
      formationId: formation.id as number,
    });
    const prepared = await args.prepare(existingResources);
    return { operation, existingResources, prepared };
  } catch (error) {
    await releaseClaim({ formation, operation, operationType, priorStatus });
    throw error;
  }
};

const renewOperation = async (operation: OperationRow): Promise<boolean> => {
  // Sequelize stamps `updatedAt` on every write, so rewriting the status renews.
  const [renewed] = await db.FormationOperation.update(
    { status: 'running' },
    { where: { id: operation.id as number, status: 'running' } }
  );
  return renewed > 0;
};

/** Runs `deploy` while renewing the lease of the operation that holds it. */
export const holdingFormationDeploy = async <T>(args: {
  operation: OperationRow;
  deploy: () => Promise<T>;
}): Promise<T> => {
  const lease = holdLease({
    intervalMs: formationDeployLeaseTtlMs() / 3,
    renew: () => {
      return renewOperation(args.operation);
    },
    onError: (error) => {
      log(
        'holdingFormationDeploy: renew failed operationId=%s %o',
        args.operation.publicId,
        loggableError(error)
      );
    },
  });
  try {
    return await args.deploy();
  } finally {
    lease.release();
  }
};
