/**
 * What a formation, its operations and its plan answer a request serving an
 * actor. A resource that is not the actor's (`formationServedActor.ts`) keeps
 * its logical id, type, action and status; what it holds is masked, and so is
 * every value read from it. Sent back, a masked value stands for the stored
 * one (`formationsDeployTemplate.ts`).
 */
import { mayReadResource } from './formationServedActor';
import {
  collectParamRefs,
  collectRefAttrs,
  collectRefs,
  isParam,
  parseRefAttr,
} from './formationsHelpers';
import { SENSITIVE_PLACEHOLDER } from './formationsSensitive';
import type {
  FormationError,
  FormationTemplate,
  MappedFormation,
  MappedFormationOperation,
  PlanChange,
  PlanResult,
  ValidationError,
} from './formationsTypes';
import { MASKED_PARAMETER_VALUE } from './sensitivePlaceholder';

/** A resource as a ledger row, an event or a failure names it. */
type Named = {
  logicalId: string;
  resourceType: string;
  physicalResourceId?: string | null;
};

/** What a request may not be told of one formation. */
export type FormationMask = {
  /** Serves an actor, so what is named outside the template is asked too. */
  serves: string;
  /** Every logical id the formation holds, and whether it is hidden. */
  hidden: ReadonlyMap<string, boolean>;
  /** The parameters a hidden declaration reads. */
  parameters: ReadonlySet<string>;
};

const HIDDEN_FAILURE =
  'The failure concerns an item that is not of the actor this request serves.';

/** Every parameter and logical id a value reads. */
const namesIn = (value: unknown): string[] => {
  return [
    ...collectParamRefs(value),
    ...collectRefs(value),
    ...collectRefAttrs(value).flatMap((refAttr) => {
      return parseRefAttr(refAttr)?.logicalId ?? [];
    }),
  ];
};

/** The actor a declaration names, literally or through a parameter. */
const declaredActor = (args: {
  template: FormationTemplate | null;
  logicalId: string;
  resolvedParameters: Record<string, string> | null;
}): string | null => {
  const named = args.template?.resources[args.logicalId]?.properties?.actor_id;
  const value = isParam(named)
    ? args.resolvedParameters?.[named.param]
    : (named ?? null);
  return typeof value === 'string' ? value : null;
};

/** `null` for a request that serves no actor, which reads everything. */
export const formationMask = async (args: {
  serves: string | null;
  template: FormationTemplate | null;
  resources: Named[];
  resolvedParameters: Record<string, string> | null;
}): Promise<FormationMask | null> => {
  const { serves, template } = args;
  if (serves === null) return null;
  const declared = Object.entries(template?.resources ?? {}).map(
    ([logicalId, { type }]) => {
      return { logicalId, resourceType: type };
    }
  );
  const byLogicalId = new Map<string, Named>(
    [...declared, ...args.resources].map((resource) => {
      return [resource.logicalId, resource];
    })
  );
  const hidden = new Map<string, boolean>();
  for (const [logicalId, resource] of byLogicalId) {
    // A ledger row is a model instance, whose columns a spread drops.
    const { resourceType, physicalResourceId } = resource;
    const readable = await mayReadResource({
      resourceType,
      physicalResourceId,
      logicalId,
      serves,
      declaredActor: declaredActor({ ...args, logicalId }),
    });
    hidden.set(logicalId, !readable);
  }
  const parameters = Object.entries(template?.resources ?? {}).flatMap(
    ([logicalId, declaration]) => {
      return hidden.get(logicalId) ? collectParamRefs(declaration) : [];
    }
  );
  return { serves, hidden, parameters: new Set(parameters) };
};

const readsHidden = (args: { mask: FormationMask; value: unknown }) => {
  return namesIn(args.value).some((name) => {
    return args.mask.hidden.get(name) || args.mask.parameters.has(name);
  });
};

/** One the formation holds, or, named by its id, one an earlier deploy held. */
const isHidden = async (args: {
  mask: FormationMask;
  resource: Named;
}): Promise<boolean> => {
  const { mask, resource } = args;
  const held = resource.physicalResourceId
    ? undefined
    : mask.hidden.get(resource.logicalId);
  if (held !== undefined) return held;
  const { logicalId, resourceType, physicalResourceId } = resource;
  return !(await mayReadResource({
    logicalId,
    resourceType,
    physicalResourceId,
    serves: mask.serves,
    declaredActor: null,
  }));
};

const maskValues = (bag: Record<string, unknown>): Record<string, unknown> => {
  return Object.fromEntries(
    Object.keys(bag).map((name) => {
      return [name, SENSITIVE_PLACEHOLDER];
    })
  );
};

const maskTemplate = (args: {
  mask: FormationMask;
  template: FormationTemplate;
}): FormationTemplate => {
  const { mask, template } = args;
  const resources = Object.fromEntries(
    Object.entries(template.resources).map(([logicalId, declaration]) => {
      if (!mask.hidden.get(logicalId)) return [logicalId, declaration];
      return [
        logicalId,
        {
          ...declaration,
          ...(declaration.properties
            ? { properties: maskValues(declaration.properties) }
            : {}),
          ...(declaration.metadata
            ? { metadata: maskValues(declaration.metadata) }
            : {}),
        },
      ];
    })
  );
  if (!template.parameters) return { ...template, resources };
  const parameters = Object.fromEntries(
    Object.entries(template.parameters).map(([name, declaration]) => {
      return mask.parameters.has(name) && declaration.default !== undefined
        ? [name, { ...declaration, default: SENSITIVE_PLACEHOLDER }]
        : [name, declaration];
    })
  ) as FormationTemplate['parameters'];
  return { ...template, resources, parameters };
};

/** The resources an error names: the one that failed, or its `failures`. */
const namedByError = (error: FormationError): Named[] => {
  const meta = (error.meta ?? {}) as Record<string, unknown>;
  const listed = [meta.failures, meta.cleanup_failures].flatMap((failures) => {
    return Array.isArray(failures) ? failures : [];
  });
  return [meta, ...listed].flatMap((entry: Record<string, unknown>) => {
    if (typeof entry.logical_id !== 'string') return [];
    return {
      logicalId: entry.logical_id,
      resourceType: String(entry.resource_type),
      physicalResourceId:
        typeof entry.physical_resource_id === 'string'
          ? entry.physical_resource_id
          : null,
    };
  });
};

const maskFailure = (error: FormationError): FormationError => {
  const { logical_id, resource_type } = (error.meta ?? {}) as Record<
    string,
    unknown
  >;
  return {
    code: error.code,
    message: HIDDEN_FAILURE,
    ...(logical_id === undefined
      ? {}
      : { meta: { logical_id, resource_type } }),
  };
};

const maskError = async (args: {
  mask: FormationMask;
  error: FormationError | null;
}): Promise<FormationError | null> => {
  const { mask, error } = args;
  if (error === null) return null;
  for (const resource of namedByError(error)) {
    if (await isHidden({ mask, resource })) return maskFailure(error);
  }
  return error;
};

const maskTemplateErrors = (args: {
  mask: FormationMask;
  errors: ValidationError[];
}): ValidationError[] => {
  return args.errors.filter(({ path }) => {
    const [section, name] = path.split(/[.[]/);
    if (section === 'resources') return !args.mask.hidden.get(name);
    return section !== 'parameters' || !args.mask.parameters.has(name);
  });
};

/** `bag` without each entry whose expression in `declared` reads a hidden value. */
const withoutHidden = <T>(args: {
  mask: FormationMask;
  bag: Record<string, T> | null;
  declared: Record<string, unknown> | undefined;
}): Record<string, T> | null => {
  if (!args.bag) return args.bag;
  return Object.fromEntries(
    Object.entries(args.bag).filter(([name]) => {
      return !readsHidden({ mask: args.mask, value: args.declared?.[name] });
    })
  );
};

const maskParameters = (args: {
  mask: FormationMask;
  resolved: Record<string, string> | null;
}): Record<string, string> | null => {
  if (!args.resolved) return args.resolved;
  return Object.fromEntries(
    Object.entries(args.resolved).map(([name, value]) => {
      return [
        name,
        args.mask.parameters.has(name) ? MASKED_PARAMETER_VALUE : value,
      ];
    })
  );
};

const maskResources = (args: {
  mask: FormationMask;
  resources: MappedFormation['resources'];
}): Pick<MappedFormation, 'resources'> => {
  if (!args.resources) return {};
  return {
    resources: args.resources.map((resource) => {
      return args.mask.hidden.get(resource.logical_id)
        ? { ...resource, physical_resource_id: null }
        : resource;
    }),
  };
};

/** The one resource a deploy fails on is one it wrote, so the actor's already. */
const isOwnFailure = (args: {
  deployed: boolean;
  error: FormationError | null;
}): boolean => {
  return args.deployed && typeof args.error?.meta?.logical_id === 'string';
};

/** `deployed`: the answer of the deploy the request made, not a read. */
export const maskFormation = async (args: {
  mask: FormationMask | null;
  formation: MappedFormation;
  deployed: boolean;
}): Promise<MappedFormation> => {
  const { mask, formation } = args;
  if (mask === null) return formation;
  const { template, template_errors: stored, resources, ...rest } = formation;
  const errors = maskTemplateErrors({ mask, errors: stored ?? [] });
  return {
    ...rest,
    template: template && maskTemplate({ mask, template }),
    outputs: withoutHidden({
      mask,
      bag: formation.outputs,
      declared: template?.outputs,
    }),
    resolved_metadata: withoutHidden({
      mask,
      bag: formation.resolved_metadata,
      declared: template?.metadata,
    }),
    resolved_parameters: maskParameters({
      mask,
      resolved: formation.resolved_parameters,
    }),
    error: isOwnFailure({ deployed: args.deployed, error: formation.error })
      ? formation.error
      : await maskError({ mask, error: formation.error }),
    ...(errors.length > 0 ? { template_errors: errors } : {}),
    ...maskResources({ mask, resources }),
  };
};

export const maskOperation = async (args: {
  mask: FormationMask | null;
  operation: MappedFormationOperation;
}): Promise<MappedFormationOperation> => {
  const { mask, operation } = args;
  if (mask === null) return operation;
  const events = await Promise.all(
    (operation.events ?? []).map(async (event) => {
      const hidden = await isHidden({
        mask,
        resource: {
          logicalId: event.logical_id,
          resourceType: event.resource_type,
          physicalResourceId: event.physical_resource_id,
        },
      });
      if (!hidden) return event;
      const { physical_resource_id: _id, error, ...kept } = event;
      return error ? { ...kept, error: maskFailure(error) } : kept;
    })
  );
  return {
    ...operation,
    events: operation.events && events,
    // A stored plan carries what each resource resolved to.
    plan: null,
    error: await maskError({
      mask,
      error: operation.error as FormationError | null,
    }),
  };
};

/** A plan writes only the actor's items, so what it hides it leaves unchanged. */
export const maskPlan = async (args: {
  mask: FormationMask | null;
  plan: PlanResult;
}): Promise<PlanResult> => {
  const { mask, plan } = args;
  if (mask === null) return plan;
  const { deployedTemplateErrors: stored, ...rest } = plan;
  const errors = maskTemplateErrors({ mask, errors: stored ?? [] });
  const changes = await Promise.all(
    plan.changes.map(async (change): Promise<PlanChange> => {
      if (change.action !== 'no_change') return change;
      if (!(await isHidden({ mask, resource: change }))) return change;
      const { logicalId, resourceType, action } = change;
      return { logicalId, resourceType, action, drifted: null };
    })
  );
  return {
    ...rest,
    changes,
    ...(errors.length > 0 ? { deployedTemplateErrors: errors } : {}),
  };
};
