import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';
import { db } from 'src/db';
import { emptyPage, type Page, paginatedList } from 'src/lib/pagination';

import { DomainError, notFound } from '../errors';
import { applyFormationTemplate } from './formationsApply';
import {
  claimFormationDeploy,
  holdingFormationDeploy,
  openFormationCreate,
} from './formationsDeployClaim';
import {
  type FormationRow,
  getFormationIncludes,
  mapFormation,
  mapFormationOperation,
  maskOf,
} from './formationsMapping';
import type {
  FormationActor,
  FormationAuthorizer,
  FormationTemplate,
  MappedFormation,
  MappedFormationOperation,
} from './formationsTypes';
import {
  authorizeFormationApply,
  authorizeFormationUpdate,
} from './formationsUpdateAuthorization';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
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
  const assertUpdateAsked = await authorizeFormationApply({
    authorize: args.authorize,
    source: { template: args.template, parameters: args.parameters },
    projectId: args.projectId,
    existingResources: [],
    unchanged: new Set(),
  });

  // The unique index is the one name check, so a create racing another for
  // the name answers the same 409 as a plain duplicate.
  const { formation, operation } = await openFormationCreate({
    values: {
      projectId: args.projectId,
      name: args.name,
      template: args.template,
      outputs: null,
      metadata: args.metadata ?? null,
    },
  }).catch((error: unknown) => {
    throw rethrowAsConflict(error, nameConflictMessage(args.name));
  });

  log(
    'createFormation: created formationId=%s operationId=%s',
    formation.publicId,
    operation.publicId
  );

  await holdingFormationDeploy({
    operation,
    deploy: () => {
      return applyFormationTemplate({
        formation,
        template: args.template,
        existingResources: [],
        projectId: args.projectId,
        actor: args.actor,
        operation,
        parameters: args.parameters,
        assertUpdateAsked,
      });
    },
  });

  const refreshed = await formations.reload(formation);

  log(
    'createFormation: formation completed formationId=%s status=%s',
    formation.publicId,
    refreshed.status
  );

  return mapFormation({
    instance: refreshed,
    serves: args.authorize.serves,
    includeResources: true,
    deployed: true,
  });
};

/** Narrowed by the stored `metadata`, never the template's `resolved_metadata`. */
export const listFormations = async (args: {
  projectIds: ProjectScope;
  serves: string | null;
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
    model: db.Formation,
    query: ({ where: pageWhere, limit, order }) => {
      return db.Formation.findAll({
        where: pageWhere,
        // What is whose is read from the resources.
        include: getFormationIncludes(args.serves !== null),
        order,
        limit,
      });
    },
    map: (f) => {
      return mapFormation({
        instance: f as FormationRow,
        serves: args.serves,
        includeResources: false,
        deployed: false,
      });
    },
  });
};

export const getFormation = async (args: {
  id: string;
  serves: string | null;
}): Promise<MappedFormation> => {
  const formation = await formations.getByPublicId({
    id: args.id,
    where: NOT_DELETED,
  });
  return mapFormation({
    instance: formation,
    serves: args.serves,
    includeResources: true,
    deployed: false,
  });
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

  // Under the claim, so the resources it authorizes are the ones it deploys
  // from; a refusal gives the claim back and leaves the stack as it was.
  const {
    operation,
    existingResources,
    prepared: assertUpdateAsked,
  } = await claimFormationDeploy({
    formation,
    operationType: 'update',
    prepare: (resources) => {
      return authorizeFormationUpdate({
        ...args,
        formation,
        existingResources: resources,
      });
    },
  });

  log('updateFormation: created operation operationId=%s', operation.publicId);

  if (args.metadata !== undefined) {
    await formation.update({ metadata: args.metadata });
  }

  await holdingFormationDeploy({
    operation,
    deploy: () => {
      return applyFormationTemplate({
        formation,
        template: args.template,
        existingResources,
        projectId: formation.projectId,
        actor: args.actor,
        operation,
        parameters: args.parameters,
        assertUpdateAsked,
      });
    },
  });

  const refreshed = await formations.reload(formation);

  return mapFormation({
    instance: refreshed,
    serves: args.authorize.serves,
    includeResources: true,
    deployed: true,
  });
};

export const listFormationEvents = async (args: {
  formationId: string;
  serves: string | null;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedFormationOperation>> => {
  const formation = await db.Formation.findOne({
    where: { publicId: args.formationId },
    include: getFormationIncludes(true),
  });
  if (!formation) return emptyPage(args);
  const mask = await maskOf({ instance: formation, serves: args.serves });

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      formationId: args.formationId,
    },
    where: { formationId: formation.id as number },
    order: [['createdAt', 'ASC']],
    model: db.FormationOperation,
    query: ({ where: pageWhere, limit, order }) => {
      return db.FormationOperation.findAll({
        where: pageWhere,
        order,
        limit,
      });
    },
    map: (op) => {
      return mapFormationOperation({ mask, operation: op });
    },
  });
};
