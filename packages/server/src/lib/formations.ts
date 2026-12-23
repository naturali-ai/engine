import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';
import { db } from 'src/db';
import { emptyPage, type Page, paginatedList } from 'src/lib/pagination';

import { DomainError, notFound } from '../errors';
import { applyFormationTemplate } from './formationsApply';
import {
  assertResourceActionsAuthorized,
  collectApplyAuthorizationRequests,
} from './formationsAuthorization';
import { applyFormationConditions } from './formationsConditions';
import { findFormationResources } from './formationsResources';
import {
  redactPlanChanges,
  redactSensitiveOutputs,
  redactTemplateSecrets,
} from './formationsSensitive';
import { storedTemplateErrors } from './formationsStoredTemplate';
import {
  type FormationActor,
  type FormationAuthorizer,
  type FormationError,
  type FormationEvent,
  formationEventToWire,
  type FormationTemplate,
  type MappedFormation,
  type MappedFormationOperation,
  type MappedFormationResource,
  type PlanResult,
  planResultToWire,
} from './formationsTypes';
import { orderedHasMany, type ResourceIncludes } from './modelIncludes';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import {
  applyFilterWhere,
  compileStructuredWhere,
  type StructuredFilter,
} from './structuredFilter';
import { rethrowAsConflict } from './uniqueViolation';

const log = createDebug('naturali-engine:formations');

const FORMATION_METADATA_COLUMN = 'Formation.metadata_jsonb';

export { getMissingParams } from './formationsHelpers';
// Plan lives next to its own helpers: it shares no query, no mapper and no
// authorization step with the three write paths here.
export { planFormation } from './formationsPlan';
// Teardown lives in its own module; re-exported so callers keep one entry point
// for the formation surface.
export { detectStaticMetadataViolations } from './formationsMetadata';
export { deleteFormation } from './formationsTeardown';
export type {
  FormationActor,
  FormationAuthorizationDenial,
  FormationAuthorizer,
  FormationError,
  FormationEvent,
  FormationTemplate,
  MappedFormation,
  MappedFormationOperation,
  MappedFormationResource,
  PlanChange,
  PlanResult,
} from './formationsTypes';
export { planResultToWire } from './formationsTypes';
export {
  parseFormationTemplateInput,
  validateFormationTemplate,
} from './formationsValidation';
export { validateFormationTemplateAsync } from './formationsValidationAsync';

// ── Mapping ───────────────────────────────────────────────────────────────

type FormationRow = InstanceType<(typeof db)['Formation']> & {
  project?: InstanceType<(typeof db)['Project']>;
  formationResources?: InstanceType<(typeof db)['FormationResource']>[];
};

const mapFormationResources = (
  instance: FormationRow
): MappedFormationResource[] => {
  return (instance.formationResources ?? []).map((r) => {
    return {
      id: r.publicId,
      logical_id: r.logicalId,
      resource_type: r.resourceType,
      physical_resource_id: r.physicalResourceId,
      status: r.status,
    };
  });
};

const templateErrorsField = (args: {
  template: FormationTemplate | null;
  projectPublicId: string;
}): Pick<MappedFormation, 'template_errors'> => {
  const errors = storedTemplateErrors(args);
  return errors.length > 0 ? { template_errors: errors } : {};
};

const mapFormation = (
  instance: FormationRow,
  includeResources = false
): MappedFormation => {
  const resources = includeResources
    ? mapFormationResources(instance)
    : undefined;

  const template = instance.template as FormationTemplate | null;
  const projectId = instance.project?.publicId ?? '';

  return {
    id: instance.publicId,
    srn: rowSrn({ type: 'formation', row: instance }),
    project_id: projectId,
    name: instance.name,
    template: template ? redactTemplateSecrets({ template }) : template,
    // A stored output resolved from a signing secret is dropped on the way out;
    // the template validator refuses new ones.
    outputs: template
      ? redactSensitiveOutputs({ template, outputs: instance.outputs })
      : instance.outputs,
    status: instance.status,
    metadata: instance.metadata ?? undefined,
    resolved_metadata: instance.resolvedMetadata,
    system_tags: instance.systemTags,
    resolved_parameters: instance.resolvedParameters,
    error: (instance.error as FormationError | null) ?? null,
    ...templateErrorsField({ template, projectPublicId: projectId }),
    ...(resources !== undefined ? { resources } : {}),
    created_at: instance.createdAt,
    updated_at: instance.updatedAt,
  };
};

const getFormationIncludes = (includeResources = false): ResourceIncludes => {
  const includes: ResourceIncludes = [{ model: db.Project, as: 'project' }];
  if (includeResources) {
    includes.push(
      orderedHasMany({ model: db.FormationResource, as: 'formationResources' })
    );
  }
  return includes;
};

/**
 * Every single-formation read wants the resources joined, so the accessor
 * pins that shape; the list query keeps the lighter one.
 */
const formations = makeResourceAccessor<FormationRow>({
  model: () => {
    return db.Formation;
  },
  includes: () => {
    return getFormationIncludes(true);
  },
  label: 'Formation',
});

/** A deleted formation reads as absent on every single-formation lookup. */
const NOT_DELETED = { status: { [Op.ne]: 'deleted' } };

// ── Public API ────────────────────────────────────────────────────────────

/**
 * The formation that holds `name` in the project, or `null`: the one lookup
 * apply-by-name and its plan decide create or update by.
 */
export const findFormationIdByName = async (args: {
  projectId: number;
  name: string;
}): Promise<string | null> => {
  const existing = await db.Formation.findOne({
    where: { projectId: args.projectId, name: args.name, ...NOT_DELETED },
  });
  return existing?.publicId ?? null;
};

/**
 * The formation a plan compares against: `formationId`, or the one holding
 * `name`; `undefined` plans a create.
 */
export const planTargetFormationId = async (args: {
  projectId: number;
  formationId?: string;
  name?: string;
}): Promise<string | undefined> => {
  if (args.name === undefined) return args.formationId;
  if (args.formationId !== undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'A plan names its formation by formation_id or by name, not both.'
    );
  }
  const held = await findFormationIdByName({
    projectId: args.projectId,
    name: args.name,
  });
  return held ?? undefined;
};

const nameConflictMessage = (name: string): string => {
  return `A formation with the name '${name}' already exists.`;
};

const assertNameAvailable = async (args: {
  projectId: number;
  name: string;
}): Promise<void> => {
  if ((await findFormationIdByName(args)) === null) return;

  log(
    'createFormation: name conflict projectId=%d name=%s',
    args.projectId,
    args.name
  );
  throw new DomainError('NAME_CONFLICT', nameConflictMessage(args.name));
};

export const createFormation = async (args: {
  projectId: number;
  name: string;
  template: FormationTemplate;
  metadata?: Record<string, unknown>;
  parameters?: Record<string, string>;
  authorize: FormationAuthorizer;
  actor: FormationActor;
}): Promise<MappedFormation> => {
  log(
    'createFormation: projectId=%d name=%s resources=%d',
    args.projectId,
    args.name,
    Object.keys(args.template.resources).length
  );
  // Before the formation row exists: a refusal must leave nothing behind, not a
  // `failed` stack the caller then has to clean up.
  await assertResourceActionsAuthorized({
    authorize: args.authorize,
    requests: await collectApplyAuthorizationRequests({
      template: applyFormationConditions({
        template: args.template,
        parameters: args.parameters,
      }).template,
      existingResources: [],
    }),
  });

  await assertNameAvailable({ projectId: args.projectId, name: args.name });

  // A create racing another for the name loses on the unique index.
  const formation = await db.Formation.create({
    projectId: args.projectId,
    name: args.name,
    template: args.template,
    outputs: null,
    status: 'creating',
    metadata: args.metadata ?? null,
  }).catch((error: unknown) => {
    throw rethrowAsConflict(error, nameConflictMessage(args.name));
  });

  log(
    'createFormation: created formation formationId=%s status=%s',
    formation.publicId,
    formation.status
  );

  const operation = await db.FormationOperation.create({
    formationId: formation.id as number,
    operationType: 'create',
    status: 'running',
    events: null,
    plan: null,
    error: null,
  });

  log(
    'createFormation: created operation operationId=%s status=%s',
    operation.publicId,
    operation.status
  );

  await applyFormationTemplate({
    formation,
    template: args.template,
    existingResources: [],
    projectId: args.projectId,
    actor: args.actor,
    operation,
    parameters: args.parameters,
  });

  const refreshed = await formations.reload(formation);

  log(
    'createFormation: formation completed formationId=%s status=%s',
    formation.publicId,
    refreshed.status
  );

  return mapFormation(refreshed, true);
};

/** Narrowed by the stored `metadata`, never the template's `resolved_metadata`. */
export const listFormations = async (args: {
  projectIds: ProjectScope;
  metadata?: StructuredFilter;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedFormation>> => {
  const where: Record<string, unknown> = {
    ...projectScopeWhere({ projectIds: args.projectIds }),
    status: { [Op.ne]: 'deleted' },
  };
  applyFilterWhere({
    where,
    fragments: compileStructuredWhere({
      filter: args.metadata,
      column: FORMATION_METADATA_COLUMN,
    }),
  });
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds: args.projectIds, metadata: args.metadata },
    where,
    order: [['createdAt', 'ASC']],
    query: ({ where: pageWhere, limit, order }) => {
      return db.Formation.findAll({
        where: pageWhere,
        include: getFormationIncludes(),
        order,
        limit,
      });
    },
    map: (f) => {
      return mapFormation(f as FormationRow);
    },
  });
};

export const getFormation = async (args: {
  id: string;
}): Promise<MappedFormation> => {
  const formation = await formations.getByPublicId({
    id: args.id,
    where: NOT_DELETED,
  });
  return mapFormation(formation, true);
};

export const updateFormation = async (args: {
  id: string;
  template: FormationTemplate;
  metadata?: Record<string, unknown> | null;
  parameters?: Record<string, string>;
  authorize: FormationAuthorizer;
  actor: FormationActor;
}): Promise<MappedFormation> => {
  log('updateFormation: formationId=%s', args.id);
  const formation = await db.Formation.findOne({
    where: { publicId: args.id, status: { [Op.ne]: 'deleted' } },
  });
  if (!formation) {
    log('updateFormation: formation not found formationId=%s', args.id);
    throw notFound({ noun: 'Formation', id: args.id });
  }

  const existingResources = await findFormationResources({
    formationId: formation.id as number,
  });

  // Ahead of the operation row and the `updating` status, so a refused update
  // leaves the stack exactly as it was.
  await assertResourceActionsAuthorized({
    authorize: args.authorize,
    requests: await collectApplyAuthorizationRequests({
      template: applyFormationConditions({
        template: args.template,
        parameters: args.parameters,
        previous: formation.resolvedParameters,
      }).template,
      existingResources,
    }),
  });

  const operation = await db.FormationOperation.create({
    formationId: formation.id as number,
    operationType: 'update',
    status: 'running',
    events: null,
    plan: null,
    error: null,
  });

  log('updateFormation: created operation operationId=%s', operation.publicId);

  await formation.update({ status: 'updating' });
  if (args.metadata !== undefined) {
    await formation.update({ metadata: args.metadata });
  }

  await applyFormationTemplate({
    formation,
    template: args.template,
    existingResources,
    projectId: formation.projectId,
    actor: args.actor,
    operation,
    parameters: args.parameters,
  });

  const refreshed = await formations.reload(formation);

  return mapFormation(refreshed, true);
};

export const listFormationEvents = async (args: {
  formationId: string;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedFormationOperation>> => {
  const formation = await db.Formation.findOne({
    where: { publicId: args.formationId },
  });
  if (!formation) return emptyPage(args);

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      formationId: args.formationId,
    },
    where: { formationId: formation.id as number },
    order: [['createdAt', 'ASC']],
    query: ({ where: pageWhere, limit, order }) => {
      return db.FormationOperation.findAll({
        where: pageWhere,
        order,
        limit,
      });
    },
    map: (op) => {
      const events = op.events as FormationEvent[] | null;
      const plan = op.plan as PlanResult | null;
      return {
        id: op.publicId,
        operation_type: op.operationType,
        status: op.status,
        events: events ? events.map(formationEventToWire) : null,
        plan: plan
          ? planResultToWire({
              ...plan,
              changes: redactPlanChanges({ changes: plan.changes }),
            })
          : null,
        error: op.error,
        created_at: op.createdAt,
        updated_at: op.updatedAt,
      };
    },
  });
};
