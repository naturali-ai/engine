import { isDeepStrictEqual } from 'node:util';

import type { db } from 'src/db';

import { isObjectRecord } from './formation-modules/formationSpecLoader';
import { isOrphanedResource } from './formationsApplyHelpers';
import {
  type DeployedResource,
  propertyComparisonFor,
} from './formationsComparison';
import { resolveParamExpressions, resolveRefs } from './formationsHelpers';
import {
  driftedFrom,
  mergeWithPrevious,
  normalizeDeclaredProperties,
} from './formationsProperties';
import {
  clearablePropertiesOf,
  getFormationModule,
  ownAppliedProperties,
} from './formationsRegistry';
import {
  maskNoEchoProperties,
  noEchoPropertiesOf,
  redactResolvedProperties,
  SENSITIVE_PLACEHOLDER,
} from './formationsSensitive';
import { collectDeletionBlockers } from './formationsTeardown';
import type {
  ChangedProperty,
  FormationTemplate,
  PlanChange,
  ResourceDeclaration,
} from './formationsTypes';

// A ref to a not-yet-created resource is left unresolved rather than thrown, so
// the raw expression surfaces in the plan's `desired` payload instead of
// failing the whole call.
const resolveParamExpressionsForDiff = (args: {
  decl: ResourceDeclaration;
  resolvedParams: Map<string, unknown>;
  templateResourceKeys: Set<string>;
  existingMap: Map<string, string>;
}): Record<string, unknown> => {
  const { decl, resolvedParams, templateResourceKeys, existingMap } = args;
  const resolvedProperties = normalizeDeclaredProperties(
    resolveParamExpressions(
      decl.properties ?? {},
      resolvedParams,
      templateResourceKeys
    ) as Record<string, unknown>
  );
  try {
    return resolveRefs(resolvedProperties, existingMap) as Record<
      string,
      unknown
    >;
  } catch {
    // A ref to a not-yet-created resource stays unresolved — surfacing the
    // raw expression in the diff is more informative than failing the plan.
    return resolvedProperties;
  }
};

// What a plan reads of an existing resource: its live properties, `gone` when
// the read says it no longer exists, `unknown` when nothing can be read, and
// `write-only` for a resource whose state of record is its last-applied one.
type LiveState = Record<string, unknown> | 'gone' | 'unknown' | 'write-only';

const readLive = async (args: {
  resourceType: string;
  physicalResourceId: string;
  projectId: number;
}): Promise<LiveState> => {
  const module = getFormationModule({ resourceType: args.resourceType });
  if (!module?.read) return 'unknown';
  try {
    const live = await module.read({
      physicalResourceId: args.physicalResourceId,
      projectId: args.projectId,
    });
    if (live !== null) return live;
    // A write-only resource reads null on every call, not on deletion.
    return module.writeOnly ? 'write-only' : 'gone';
  } catch {
    return 'unknown';
  }
};

const driftOf = (args: {
  live: LiveState;
  lastApplied: Record<string, unknown>;
  comparison: ReturnType<typeof propertyComparisonFor>;
}): boolean | null => {
  const { live } = args;
  if (live === 'gone') return true;
  if (typeof live === 'string') return null;
  return driftedFrom({ ...args, live });
};

// A path under a masked value reads as the mask, never as what it hides.
const valueAt = (args: {
  properties: Record<string, unknown>;
  path: string[];
}): unknown => {
  let value: unknown = args.properties;
  for (const segment of args.path) {
    if (isDeepStrictEqual(value, SENSITIVE_PLACEHOLDER)) return value;
    if (!isObjectRecord(value)) return null;
    value = value[segment];
  }
  return value ?? null;
};

/** Each changed path, its values read from the redacted sides only. */
const changedPropertiesOf = (args: {
  paths: string[][];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  resourceType: string;
  comparison: ReturnType<typeof propertyComparisonFor>;
  noEcho: readonly string[];
}): ChangedProperty[] => {
  const redact = (properties: Record<string, unknown>) => {
    return redactResolvedProperties({
      resourceType: args.resourceType,
      properties: args.comparison.comparable(properties),
      noEcho: args.noEcho,
    });
  };
  const before = redact(args.before);
  const after = redact(args.after);
  return args.paths.map((path) => {
    return {
      path: path.join('.'),
      before: valueAt({ properties: before, path }),
      after: valueAt({ properties: after, path }),
    };
  });
};

const currentOf = (args: {
  live: LiveState;
  lastAppliedProperties: Record<string, unknown> | null | undefined;
}): Record<string, unknown> | null => {
  if (args.live === 'write-only') return args.lastAppliedProperties ?? null;
  return typeof args.live === 'object' ? args.live : null;
};

// A property reading a `no_echo` parameter now or at the last deploy.
const noEchoOf = (args: {
  decl: ResourceDeclaration;
  template: FormationTemplate;
  deployed: DeployedResource | undefined;
}): string[] => {
  return [
    ...noEchoPropertiesOf({ declaration: args.decl, template: args.template }),
    ...noEchoPropertiesOf({
      declaration: args.deployed?.declaration,
      template: args.deployed?.template,
    }),
  ];
};

export const planResourceChange = async (args: {
  logicalId: string;
  decl: ResourceDeclaration;
  /** The template `decl` is in, whose `no_echo` parameters it may read. */
  template: FormationTemplate;
  physicalResourceId: string | undefined;
  projectId: number;
  resolvedParams: Map<string, unknown>;
  existingMap: Map<string, string>;
  templateResourceKeys: Set<string>;
  lastAppliedProperties?: Record<string, unknown> | null;
  /** This resource in the formation's last deploy. */
  deployed: DeployedResource | undefined;
}): Promise<PlanChange> => {
  const { logicalId, decl, physicalResourceId, lastAppliedProperties } = args;
  const resolvedProperties = resolveParamExpressionsForDiff(args);
  const noEcho = noEchoOf(args);

  if (!physicalResourceId) {
    return {
      logicalId,
      resourceType: decl.type,
      action: 'create',
      diff: {
        desired: maskNoEchoProperties({
          properties: resolvedProperties,
          noEcho,
        }),
        current: null,
      },
    };
  }

  const lastApplied = ownAppliedProperties({
    resourceType: decl.type,
    lastApplied: lastAppliedProperties,
  });
  const comparison = propertyComparisonFor({
    declared: { type: decl.type, properties: resolvedProperties },
    deployed: args.deployed,
  });
  // The verdict apply takes, from the same inputs: live state never decides
  // the action, so the plan previews what the deploy does.
  const {
    merged: desired,
    changed,
    changedPaths,
  } = mergeWithPrevious({
    resolved: resolvedProperties,
    lastApplied,
    clearable: clearablePropertiesOf(decl.type),
    uncleared: 'keep',
    comparison,
  });
  const live = await readLive({
    resourceType: decl.type,
    physicalResourceId,
    projectId: args.projectId,
  });
  const current = currentOf({ live, lastAppliedProperties });
  return {
    logicalId,
    resourceType: decl.type,
    physicalResourceId,
    action: changed ? 'update' : 'no_change',
    drifted: driftOf({ live, lastApplied, comparison }),
    ...(changed
      ? {
          changedProperties: changedPropertiesOf({
            paths: changedPaths,
            before: lastApplied,
            after: desired,
            resourceType: decl.type,
            comparison,
            noEcho,
          }),
        }
      : {}),
    diff: {
      desired: maskNoEchoProperties({ properties: desired, noEcho }),
      current: current && maskNoEchoProperties({ properties: current, noEcho }),
    },
  };
};

// Ledger resources the new template no longer declares are deleted on the next
// `update-formation`, so surfacing them keeps `plan` and `update` reporting the
// same set. Tombstoned rows are excluded, or a resource removed in a prior
// deploy would keep showing up as pending. A delete the resource will refuse
// carries the refusal, asked with the same pre-flight a teardown runs.
export const computeOrphanedPlanChanges = async (args: {
  templateResourceKeys: Set<string>;
  existingResources: InstanceType<(typeof db)['FormationResource']>[];
}): Promise<PlanChange[]> => {
  const { templateResourceKeys, existingResources } = args;
  const orphans = existingResources.filter((resource) => {
    return isOrphanedResource({
      resource,
      declaredLogicalIds: templateResourceKeys,
    });
  });
  const blockers = new Map(
    (await collectDeletionBlockers(orphans)).map((event) => {
      return [event.logicalId, event.error];
    })
  );
  return orphans.map((r) => {
    const blocker = blockers.get(r.logicalId);
    return {
      logicalId: r.logicalId,
      resourceType: r.resourceType,
      ...(r.physicalResourceId
        ? { physicalResourceId: r.physicalResourceId }
        : {}),
      action: 'delete' as const,
      ...(blocker ? { deletionBlocker: blocker } : {}),
    };
  });
};
