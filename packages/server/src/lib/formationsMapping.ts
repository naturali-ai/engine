import { db } from 'src/db';

import {
  type FormationMask,
  formationMask,
  maskFormation,
  maskOperation,
} from './formationServedView';
import {
  redactPlanChanges,
  redactSensitiveOutputs,
  redactTemplateSecrets,
} from './formationsSensitive';
import { storedTemplateErrors } from './formationsStoredTemplate';
import {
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
import { rowSrn } from './srnNames';

export type FormationRow = InstanceType<(typeof db)['Formation']> & {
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

const toMappedFormation = (
  instance: FormationRow,
  includeResources: boolean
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

export const maskOf = (args: {
  instance: FormationRow;
  serves: string | null;
}) => {
  const { instance, serves } = args;
  return formationMask({
    serves,
    template: instance.template as FormationTemplate | null,
    resources: instance.formationResources ?? [],
    resolvedParameters: instance.resolvedParameters,
  });
};

/** The one way a formation row becomes an answer: as `serves` may read it. */
export const mapFormation = async (args: {
  instance: FormationRow;
  /** The actor the request serves; `null` when it serves none. */
  serves: string | null;
  includeResources: boolean;
  /** Whether this answers the deploy the request made. */
  deployed: boolean;
}): Promise<MappedFormation> => {
  return maskFormation({
    mask: await maskOf(args),
    formation: toMappedFormation(args.instance, args.includeResources),
    deployed: args.deployed,
  });
};

export const getFormationIncludes = (
  includeResources: boolean
): ResourceIncludes => {
  const includes: ResourceIncludes = [{ model: db.Project, as: 'project' }];
  if (includeResources) {
    includes.push(
      orderedHasMany({ model: db.FormationResource, as: 'formationResources' })
    );
  }
  return includes;
};

export const mapFormationOperation = (args: {
  /** What the request may not read of the operation's formation. */
  mask: FormationMask | null;
  operation: InstanceType<(typeof db)['FormationOperation']>;
}): Promise<MappedFormationOperation> => {
  const { mask, operation: row } = args;
  const events = row.events as FormationEvent[] | null;
  const plan = row.plan as PlanResult | null;
  const operation = {
    id: row.publicId,
    operation_type: row.operationType,
    status: row.status,
    events: events ? events.map(formationEventToWire) : null,
    plan: plan
      ? planResultToWire({
          ...plan,
          changes: redactPlanChanges({ changes: plan.changes }),
        })
      : null,
    error: row.error,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
  return maskOperation({ mask, operation });
};
