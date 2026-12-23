import createDebug from 'debug';
import { db } from 'src/db';

import { notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import { currentCausationChain } from './eventCausation';
import { paginatedList } from './pagination';
import { registerResourceFieldMap } from './policyCompiler';
import { resourceWorkAuthority } from './resourceWork';
import { rowSrn } from './srnNames';
import {
  INTERNAL_FAILURE,
  type StoredError,
  toStoredError,
} from './storedError';
import { enqueueFiring } from './triggerFiringQueue';
import type { FiringOutcome } from './triggerFiringTargets';
import { announceFiringSettled } from './triggerFiringWait';
import {
  parseWorkAuthority,
  storedAuthority,
  type WorkAuthority,
} from './workAuthority';

const log = createDebug('naturali-engine:triggers');

registerResourceFieldMap({
  resourceType: 'trigger_firing',
  parentType: 'trigger',
  publicIdColumn: { column: 'publicId' },
});

type TriggerFiringInstance = InstanceType<(typeof db)['TriggerFiring']> & {
  trigger?: InstanceType<(typeof db)['Trigger']>;
  project?: InstanceType<(typeof db)['Project']>;
};

export const mapTriggerFiring = (instance: TriggerFiringInstance) => {
  return {
    id: instance.publicId,
    srn: rowSrn({
      type: 'trigger_firing',
      row: instance,
      parent: { type: 'trigger', row: instance.trigger },
    }),
    trigger_id: instance.trigger?.publicId,
    project_id: instance.project?.publicId,
    source: instance.source,
    status: instance.status,
    input: instance.input,
    result: instance.result,
    error: instance.error,
    idempotency_key: instance.idempotencyKey,
    attempts: instance.attempts,
    acted_as:
      instance.actedAsPrincipalType && instance.actedAsPrincipalId
        ? {
            principal_type: instance.actedAsPrincipalType,
            principal_id: instance.actedAsPrincipalId,
            acts_for: parseWorkAuthority(instance.authority)?.actsFor ?? null,
          }
        : null,
    started_at: instance.startedAt,
    completed_at: instance.completedAt,
    created_at: instance.createdAt,
    updated_at: instance.updatedAt,
  };
};

const firingIncludes = () => {
  return [
    { model: db.Trigger, as: 'trigger' },
    { model: db.Project, as: 'project' },
  ];
};

/** What a firing's row is written with. */
export type NewFiring = {
  triggerId: number;
  projectId: number;
  source: string;
  input: Record<string, unknown> | null;
  /** See `TriggerFiring.idempotencyKey`. */
  idempotencyKey?: string | null;
  /** See `TriggerFiring.causationChain`. */
  causationChain: readonly string[];
  /** What the firing runs under; null records a firing refused before it had one. */
  authority: WorkAuthority | null;
  /** The caller's own, which waits sealed with the firing's item. */
  toolContext?: Record<string, string> | null;
  /** Why it never reaches its target: the row is written terminal. */
  refusal?: StoredError;
};

type FiringInstance = InstanceType<(typeof db)['TriggerFiring']>;

/**
 * Writes a firing with the queue item that runs it, both or neither; a refused
 * one is written terminal and has none. The only writer of the row
 * (`tests/harness/triggerFiringWrites.test.mjs`).
 */
export const createFiringRecord = async (
  args: NewFiring & { transaction?: Transaction }
): Promise<FiringInstance> => {
  const authority = await storedAuthority(args);
  const write = async (transaction: Transaction): Promise<FiringInstance> => {
    const firing = await db.TriggerFiring.create(
      {
        authority,
        triggerId: args.triggerId,
        projectId: args.projectId,
        source: args.source,
        status: args.refusal ? 'failed' : 'queued',
        input: args.input,
        result: null,
        error: args.refusal ?? null,
        idempotencyKey: args.idempotencyKey ?? null,
        causationChain: [...args.causationChain],
        startedAt: null,
        completedAt: args.refusal ? new Date() : null,
      },
      { transaction }
    );
    if (!args.refusal) {
      await enqueueFiring({
        firingId: firing.publicId,
        toolContext: args.toolContext,
        transaction,
      });
    }
    return firing;
  };
  const firing = await (args.transaction
    ? write(args.transaction)
    : db.sequelize.transaction(write));
  log('createFiringRecord: id=%s source=%s', firing.publicId, args.source);
  return firing;
};

const OPEN_FIRING_STATUSES = ['queued', 'running'];

export const isOpenFiring = (firing: FiringInstance): boolean => {
  return OPEN_FIRING_STATUSES.includes(firing.status);
};

/** Settles a firing once: a later outcome changes nothing. */
export const settleFiring = async (args: {
  firing: FiringInstance;
  outcome: FiringOutcome;
}): Promise<void> => {
  const { firing, outcome } = args;
  const failed = 'error' in outcome;
  await db.TriggerFiring.update(
    {
      ...outcome,
      status: failed ? 'failed' : 'completed',
      completedAt: new Date(),
    },
    { where: { id: firing.id as number, status: OPEN_FIRING_STATUSES } }
  );
  log('settleFiring: id=%s failed=%s', firing.publicId, failed);
  announceFiringSettled(firing.publicId);
};

/**
 * Firings of one trigger, scoped by the trigger's public id through the join it
 * already needs for `mapTriggerFiring`.
 *
 * It deliberately does not re-resolve the trigger first: the only caller is the
 * route, which resolves it through `getTrigger` to authorize against its project
 * — so a second lookup here restated the "trigger not found" rule in a branch no
 * request could reach. An unknown id simply yields an empty page.
 */
export const listTriggerFirings = async (args: {
  triggerPublicId: string;
  /** The compiled read policy: only the firings evaluation allows. */
  policyWhere?: Record<string, unknown>;
  limit?: number;
  cursor?: string;
}) => {
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { triggerPublicId: args.triggerPublicId },
    where: args.policyWhere,
    order: [['createdAt', 'DESC']],
    query: ({ where, limit, order }) => {
      return db.TriggerFiring.findAll({
        where,
        include: [
          {
            model: db.Trigger,
            as: 'trigger',
            where: { publicId: args.triggerPublicId },
            required: true,
          },
          { model: db.Project, as: 'project' },
        ],
        order,
        limit,
      });
    },
    map: (row) => {
      return mapTriggerFiring(row);
    },
  });
};

export const getTriggerFiring = async (args: { id: string }) => {
  const firing = await db.TriggerFiring.findOne({
    where: { publicId: args.id },
    include: firingIncludes(),
  });
  if (!firing) {
    throw notFound({ noun: 'Trigger firing', id: args.id });
  }
  return mapTriggerFiring(firing);
};

/**
 * The authority a firing runs under: the trigger's `policy_ids`, acting as the
 * trigger for nobody when nobody called it; held to the caller's authority,
 * acting as the caller, when someone did.
 */
export const firingWorkAuthority = async (args: {
  triggerPublicId: string;
  projectId: number;
  startedBy: WorkAuthority | null;
}): Promise<WorkAuthority> => {
  log('firingWorkAuthority: trigger=%s', args.triggerPublicId);
  const authority = await resourceWorkAuthority({
    carrier: 'triggers',
    id: args.triggerPublicId,
    projectId: args.projectId,
    startedBy: args.startedBy,
    starts: [],
  });
  // A firing begins a chain no firing's work may fire from.
  return { ...authority, trigger: args.triggerPublicId };
};

/** An unprompted firing's authority, or null when the project holds no such trigger. */
export const triggerAuthorityIn = async (args: {
  triggerPublicId: string;
  projectId: number;
}): Promise<WorkAuthority | null> => {
  const trigger = await db.Trigger.findOne({
    attributes: ['id'],
    where: { publicId: args.triggerPublicId, projectId: args.projectId },
  });
  return trigger ? firingWorkAuthority({ ...args, startedBy: null }) : null;
};

/**
 * Records a firing nobody called that was refused before it reached its
 * target, as a terminal `failed` firing: no caller would see the refusal, so
 * it goes where an operator reads a trigger's history. Every unattended
 * refusal (`schedule`, `event`) is written here.
 */
export const recordRefusedFiring = async (args: {
  trigger: InstanceType<(typeof db)['Trigger']>;
  source: 'schedule' | 'event';
  /** Marks an event's (event, trigger) pair as answered. */
  idempotencyKey?: string;
  input: Record<string, unknown> | null;
  error: unknown;
  /** The write that answers for the firing, such as its schedule's advance. */
  transaction?: Transaction;
}): Promise<void> => {
  log(
    'recordRefusedFiring: trigger=%s source=%s',
    args.trigger.publicId,
    args.source
  );
  await createFiringRecord({
    triggerId: args.trigger.id as number,
    projectId: args.trigger.projectId as number,
    source: args.source,
    idempotencyKey: args.idempotencyKey,
    input: args.input,
    causationChain: currentCausationChain(),
    authority: null,
    transaction: args.transaction,
    refusal: toStoredError({
      error: args.error,
      opaque: INTERNAL_FAILURE,
      label: 'trigger firing',
    }),
  });
};
