import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { emitResourceEvent } from './eventBus';
import { paginatedList } from './pagination';
import { PLAN_STATE_COLUMNS } from './planColumns';
import {
  PLAN_STATES,
  type PlanQuota,
  type PlanState,
  type PlanStateTerms,
  readGracePeriod,
  readPlanName,
  readPlanStates,
} from './planShape';
import { projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import { isForeignKeyViolation } from './uniqueViolation';
import { assertWriterHolds, type Writer } from './writerRule';

const log = createDebug('naturali-engine:plans');

export type PlanRow = InstanceType<typeof db.Plan> & {
  project: InstanceType<typeof db.Project>;
};

const planIncludes = () => {
  return [{ model: db.Project, as: 'project' }];
};

export const plans = makeResourceAccessor<PlanRow>({
  model: () => {
    return db.Plan;
  },
  includes: planIncludes,
  label: 'Plan',
});

const readQuotas = (quotas: PlanRow['activeQuotas']) => {
  return quotas.map((quota) => {
    return { ...quota, per_key: quota.per_key === true };
  });
};

const mapPlan = (row: PlanRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'plan', row }),
    project_id: row.project.publicId,
    name: row.name,
    grace_period_seconds: row.gracePeriodSeconds,
    states: {
      active: {
        quotas: readQuotas(row.activeQuotas),
        policy_ids: row.activePolicyIds,
        features: row.activeFeatures,
      },
      past_due: {
        quotas: readQuotas(row.pastDueQuotas),
        policy_ids: row.pastDuePolicyIds,
        features: row.pastDueFeatures,
      },
      ended: {
        quotas: readQuotas(row.endedQuotas),
        policy_ids: row.endedPolicyIds,
        features: row.endedFeatures,
      },
    },
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export type MappedPlan = ReturnType<typeof mapPlan>;

/** The columns of each state written, whose policies its writer holds. */
const stateColumns = async (args: {
  states: Partial<Record<PlanState, PlanStateTerms>>;
  projectId: number;
  writer: Writer;
}): Promise<Record<string, PlanQuota[] | string[]>> => {
  const columns: Record<string, PlanQuota[] | string[]> = {};
  for (const state of PLAN_STATES) {
    const terms = args.states[state];
    if (!terms) continue;
    const policies = await assertWriterHolds({
      carrier: 'plans',
      writer: args.writer,
      projectId: args.projectId,
      carried: {
        policyIds: terms.policyIds,
        field: `states.${state}.policy_ids`,
      },
    });
    columns[PLAN_STATE_COLUMNS[state].quotas] = terms.quotas;
    columns[PLAN_STATE_COLUMNS[state].features] = terms.features;
    columns[PLAN_STATE_COLUMNS[state].policyIds] = policies.map((policy) => {
      return policy.publicId;
    });
  }
  return columns;
};

export const createPlan = async (args: {
  projectId: number;
  name: unknown;
  gracePeriodSeconds: unknown;
  states: unknown;
  writer: Writer;
}): Promise<MappedPlan> => {
  log('createPlan: projectId=%d', args.projectId);
  const name = readPlanName(args.name);
  const gracePeriodSeconds = readGracePeriod(args.gracePeriodSeconds ?? 0);
  const states = readPlanStates({ states: args.states, every: true });
  const row = await db.Plan.create({
    projectId: args.projectId,
    name,
    gracePeriodSeconds,
    ...(await stateColumns({ ...args, states })),
  });
  log('createPlan: created id=%s', row.publicId);
  return mapPlan(await plans.reload(row));
};

export const getPlan = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<MappedPlan> => {
  return mapPlan(await plans.getByPublicId(args));
};

export const listPlans = async (args: {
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
    model: db.Plan,
    query: ({ where, limit, order }) => {
      return db.Plan.findAll({
        where,
        include: planIncludes(),
        order,
        limit,
      }) as Promise<PlanRow[]>;
    },
    map: mapPlan,
  });
};

/**
 * A state sent replaces that state whole; an absent field stays. The event
 * commits with the write: it tells what every subscriber has may have changed.
 */
export const updatePlan = async (args: {
  id: string;
  projectIds?: number[];
  name?: unknown;
  gracePeriodSeconds?: unknown;
  states?: unknown;
  writer: Writer;
}): Promise<MappedPlan> => {
  log('updatePlan: id=%s', args.id);
  const row = await plans.getByPublicId(args);
  const { writer } = args;
  const states =
    args.states === undefined
      ? {}
      : readPlanStates({ states: args.states, every: false });
  const values = {
    ...(args.name === undefined ? {} : { name: readPlanName(args.name) }),
    ...(args.gracePeriodSeconds === undefined
      ? {}
      : { gracePeriodSeconds: readGracePeriod(args.gracePeriodSeconds) }),
    ...(await stateColumns({ states, projectId: row.projectId, writer })),
  };
  return db.sequelize.transaction(async (transaction) => {
    await row.update(values, { transaction });
    const plan = mapPlan(await plans.reload(row, { transaction }));
    await emitResourceEvent({
      transaction,
      type: 'plans.updated',
      projectId: row.projectId,
      projectPublicId: plan.project_id,
      resourceType: 'plan',
      resourceId: plan.id,
      data: plan,
    });
    return plan;
  });
};

export const deletePlan = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<void> => {
  log('deletePlan: id=%s', args.id);
  const row = await plans.getByPublicId(args);
  // The foreign key refuses it, so a subscription written meanwhile counts too.
  try {
    await row.destroy();
  } catch (error) {
    if (!isForeignKeyViolation(error)) throw error;
    throw new DomainError(
      'PLAN_IN_USE',
      `Plan '${row.publicId}' has subscriptions and cannot be deleted.`,
      {
        subscription_count: await db.Subscription.count({
          where: { planId: row.id },
        }),
      }
    );
  }
};
