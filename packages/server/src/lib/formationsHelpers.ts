import { type Dag, topologicalWaves } from './dag';
import {
  intrinsicKind,
  type ParamExpression,
  type RefAttrExpression,
  type RefExpression,
  type SrnExpression,
  type SubExpression,
} from './formationIntrinsics';
import { PSEUDO_PARAMETER_NAMES } from './formationPseudoParameters';
import {
  parameterText,
  resolveParameterValues,
  resolveTemplateValues,
} from './formationsParameters';
import type {
  FormationTemplate,
  ParameterDeclaration,
} from './formationsTypes';
import { projectSrn } from './srnNames';

// ── Ref Utilities ─────────────────────────────────────────────────────────

export const isRef = (value: unknown): value is RefExpression => {
  return intrinsicKind(value) === 'ref';
};

export const isSrnExpression = (value: unknown): value is SrnExpression => {
  return intrinsicKind(value) === 'srn';
};

/** The logical ids a value refers to: every `ref` and `srn` target. */
export const collectRefs = (value: unknown): string[] => {
  if (isRef(value)) return [value.ref];
  if (isSrnExpression(value)) return [value.srn];
  // Stryker disable next-line ConditionalExpression: Object.values below reads an array's items the same way.
  if (Array.isArray(value)) return value.flatMap(collectRefs);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).flatMap(collectRefs);
  }
  return [];
};

export const isSub = (value: unknown): value is SubExpression => {
  return intrinsicKind(value) === 'sub';
};

const SUB_PARAM_RE = /\$\{([^}]+)\}/g;

/** A declared resource's SRN once it exists, `undefined` before. */
export type FormationSrnOf = (logicalId: string) => string | undefined;

/** The SRNs of a formation's resources in one project, as `resolvedIds` holds them. */
export const formationSrnOf = (args: {
  template: FormationTemplate;
  resolvedIds: ReadonlyMap<string, string>;
  projectPublicId: string | null;
}): FormationSrnOf => {
  const { projectPublicId } = args;
  return (logicalId) => {
    const id = args.resolvedIds.get(logicalId);
    const declaration = args.template.resources[logicalId];
    if (id === undefined || !declaration || !projectPublicId) return undefined;
    return projectSrn({
      projectId: projectPublicId,
      type: declaration.type,
      id,
    });
  };
};

/**
 * What an expression naming a resource that has no id yet becomes: a failure
 * (`fail`, the apply's), or the expression as declared (`declared`, the plan's).
 */
export type UnresolvedExpressions = 'fail' | 'declared';

const resolved = (args: {
  kind: string;
  logicalId: string;
  value: string | undefined;
  expression: unknown;
  unresolved: UnresolvedExpressions;
}): unknown => {
  if (args.value !== undefined) return args.value;
  if (args.unresolved === 'declared') return args.expression;
  throw new Error(`Unresolved ${args.kind}: ${args.logicalId}`);
};

/** `value` with each `ref`, `srn` and resource `sub` replaced by what it names. */
export const resolveResourceExpressions = (args: {
  value: unknown;
  resolvedIds: ReadonlyMap<string, string>;
  /** Without it, an `srn` expression is unresolved, like a missing `ref`. */
  srnOf?: FormationSrnOf;
  unresolved: UnresolvedExpressions;
}): unknown => {
  const { value, resolvedIds, srnOf, unresolved } = args;
  if (isRef(value)) {
    const logicalId = value.ref;
    return resolved({
      kind: 'ref',
      logicalId,
      value: resolvedIds.get(logicalId),
      expression: value,
      unresolved,
    });
  }
  if (isSrnExpression(value)) {
    const logicalId = value.srn;
    return resolved({
      kind: 'srn',
      logicalId,
      value: srnOf?.(logicalId),
      expression: value,
      unresolved,
    });
  }
  if (isSub(value)) {
    // A sub surviving param resolution only carries resource logical ids and
    // `body.*` tokens. Substitute physical ids; leave `body.*` (resolved at
    // tool-call time) intact.
    return value.sub.replace(SUB_PARAM_RE, (original, name: string) => {
      return resolvedIds.get(name) ?? original;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      return resolveResourceExpressions({ ...args, value: item });
    });
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[k] = resolveResourceExpressions({ ...args, value: v });
    }
    return result;
  }
  return value;
};

/** Without `srnOf`, an `srn` expression is unresolved, like a missing `ref`. */
export const resolveRefs = (
  value: unknown,
  resolvedIds: ReadonlyMap<string, string>,
  srnOf?: FormationSrnOf
): unknown => {
  return resolveResourceExpressions({
    value,
    resolvedIds,
    srnOf,
    // Stryker disable next-line StringLiteral: every value but 'declared' fails.
    unresolved: 'fail',
  });
};

export const isRefAttr = (value: unknown): value is RefAttrExpression => {
  return intrinsicKind(value) === 'ref_attr';
};

export const collectRefAttrs = (value: unknown): string[] => {
  if (isRefAttr(value)) return [value.ref_attr];
  // Stryker disable next-line ConditionalExpression: Object.values below reads an array's items the same way.
  if (Array.isArray(value)) return value.flatMap(collectRefAttrs);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).flatMap(
      collectRefAttrs
    );
  }
  return [];
};

/**
 * Parses a ref_attr string of the form `"<LogicalId>.<attributeName>"`.
 * Returns `null` if the separator is missing or either part is empty.
 */
export const parseRefAttr = (
  refAttr: string
): { logicalId: string; attrName: string } | null => {
  const dotIndex = refAttr.indexOf('.');
  if (dotIndex <= 0) return null;
  const logicalId = refAttr.slice(0, dotIndex);
  const attrName = refAttr.slice(dotIndex + 1);
  if (!attrName) return null;
  return { logicalId, attrName };
};

// ── Param Utilities ───────────────────────────────────────────────────────

export const isParam = (value: unknown): value is ParamExpression => {
  return intrinsicKind(value) === 'param';
};

/**
 * The `${Name}` tokens of one sub that name something in the template — a
 * parameter or a resource logical id. `body.*` tokens are tool arguments,
 * filled at call time, so no deploy-time check may count them.
 */
const templateTokensOf = (sub: string): string[] => {
  return [...sub.matchAll(SUB_PARAM_RE)]
    .map((m) => {
      return m[1];
    })
    .filter((name) => {
      return !name.startsWith('body.');
    });
};

/**
 * Collects every template token found inside sub expressions. A token may
 * name a template parameter or a resource logical id — callers disambiguate.
 */
const collectSubTokens = (value: unknown): string[] => {
  if (isSub(value)) return templateTokensOf(value.sub);
  // Stryker disable next-line ConditionalExpression: Object.values below reads an array's items the same way.
  if (Array.isArray(value)) return value.flatMap(collectSubTokens);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).flatMap(
      collectSubTokens
    );
  }
  // Stryker disable next-line ArrayDeclaration: the caller keeps only declared logical ids, which a sentinel is not.
  return [];
};

export const collectParamRefs = (value: unknown): string[] => {
  if (isParam(value)) return [value.param];
  if (isSub(value)) return templateTokensOf(value.sub);
  // Stryker disable next-line ConditionalExpression: Object.values below reads an array's items the same way.
  if (Array.isArray(value)) return value.flatMap(collectParamRefs);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).flatMap(
      collectParamRefs
    );
  }
  return [];
};

export const resolveParamExpressions = (
  value: unknown,
  resolvedParams: Map<string, unknown>,
  resourceLogicalIds?: Set<string>
): unknown => {
  if (isParam(value)) {
    // An unresolved param drops the field, preserving the existing value. The
    // only way one reaches here unresolved is an explicit "use previous value"
    // — missing required params are rejected upstream.
    return resolvedParams.get(value.param);
  }
  if (isSub(value)) {
    let hasUnresolved = false;
    let hasResourceRef = false;
    const replaced = value.sub.replace(
      SUB_PARAM_RE,
      (original, name: string) => {
        // body.xxx refs are resolved at tool-call time, not formation-apply time
        if (name.startsWith('body.')) return original;
        // Resource logical ids are resolved to physical ids later, by
        // resolveRefs at apply time — keep the token and the sub wrapper.
        if (resourceLogicalIds?.has(name)) {
          hasResourceRef = true;
          return original;
        }
        const resolved = resolvedParams.get(name);
        if (resolved === undefined) {
          hasUnresolved = true;
          return original;
        }
        return parameterText(resolved);
      }
    );
    // If any (non-body) param in the interpolation was kept/omitted, drop the
    // whole value so the previous value is preserved rather than writing a
    // partially-substituted string.
    if (hasUnresolved) return undefined;
    return hasResourceRef ? { sub: replaced } : replaced;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      return resolveParamExpressions(item, resolvedParams, resourceLogicalIds);
    });
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[k] = resolveParamExpressions(
        v,
        resolvedParams,
        resourceLogicalIds
      );
    }
    return result;
  }
  return value;
};

// Placeholder written to `resolvedParameters` for `no_echo` parameters so a
// deploy's parameter set stays auditable without persisting the sensitive value.
const MASKED_PARAMETER_VALUE = '***';

/**
 * The parameter values applied at a deploy, `no_echo` ones masked; null when
 * there are none. An omitted `use_previous_value` parameter keeps the value
 * `previous` (the last successful deploy's record) holds for it.
 */
export const buildAuditableParameters = (args: {
  template: FormationTemplate;
  provided?: Record<string, string>;
  previous: Record<string, string> | null;
}): Record<string, string> | null => {
  const { template, provided, previous } = args;
  if (!template.parameters) return null;
  const resolved = resolveParameterValues(template, provided);
  const result: Record<string, string> = {};
  for (const [name, decl] of Object.entries(template.parameters)) {
    const value = resolved.get(name);
    if (value !== undefined) {
      result[name] = decl.no_echo
        ? MASKED_PARAMETER_VALUE
        : parameterText(value);
    } else if (decl.use_previous_value && previous?.[name] !== undefined) {
      result[name] = previous[name];
    }
  }
  return Object.keys(result).length > 0 ? result : null;
};

// Runs on every template, not only when values resolved: an omitted `use_previous_value` parameter yields no map entry, yet
// its expression must still be stripped so the existing value is preserved
// rather than the raw expression written as the new one.
export const resolveWorkingTemplate = (args: {
  template: FormationTemplate;
  parameters?: Record<string, string>;
  projectPublicId: string;
}): FormationTemplate => {
  const { template, parameters } = args;
  return resolveParamExpressions(
    template,
    resolveTemplateValues({
      template,
      provided: parameters,
      projectPublicId: args.projectPublicId,
    }),
    new Set(Object.keys(template.resources))
  ) as FormationTemplate;
};

const paramHasValue = (args: {
  decl: ParameterDeclaration | undefined;
  providedValue: string | undefined;
  forUpdate: boolean;
}): boolean => {
  const { decl, providedValue, forUpdate } = args;
  if (providedValue !== undefined && providedValue !== '') return true;
  if (decl?.default !== undefined) return true;
  // A `use_previous_value` parameter reuses its stored value, so it satisfies
  // the requirement without an explicit value — but only on update, where a
  // previous value exists. On create there is nothing to reuse.
  return forUpdate && decl?.use_previous_value === true;
};

export const getMissingParams = (
  template: FormationTemplate,
  provided?: Record<string, string>,
  forUpdate = false
): string[] => {
  const logicalIds = new Set(Object.keys(template.resources));
  const usedParams = new Set(
    [
      ...collectParamRefs(template.resources),
      ...collectParamRefs(template.outputs ?? {}),
      ...collectParamRefs(template.metadata ?? {}),
      ...collectParamRefs(template.conditions ?? {}),
    ].filter((name) => {
      // A sub token naming a resource logical id is a resource ref, not a param.
      if (logicalIds.has(name)) return false;
      return !PSEUDO_PARAMETER_NAMES.has(name);
    })
  );

  return [...usedParams].filter((name) => {
    return !paramHasValue({
      decl: template.parameters?.[name],
      providedValue: provided?.[name],
      forUpdate,
    });
  });
};

export const missingParameterErrors = (args: {
  template: FormationTemplate;
  provided: Record<string, string> | undefined;
  forUpdate: boolean;
}): { path: string; message: string }[] => {
  return getMissingParams(args.template, args.provided, args.forUpdate).map(
    (name) => {
      return {
        path: `parameters.${name}`,
        message: `Parameter '${name}' is required and cannot be empty`,
      };
    }
  );
};

// ── Dependency Graph ──────────────────────────────────────────────────────

// Every resource a declaration names: by `ref`, by a `ref_attr` (read once
// that resource is written), by a `sub` token, or in `depends_on`.
const dependenciesOf = (args: {
  logicalId: string;
  decl: FormationTemplate['resources'][string];
  logicalIds: Set<string>;
  dependsOn: boolean;
}): Set<string> => {
  const { decl, logicalIds } = args;
  const named = [
    ...collectRefs(decl.properties),
    ...collectRefAttrs(decl.properties).flatMap((refAttr) => {
      const target = parseRefAttr(refAttr)?.logicalId;
      return target ? [target] : [];
    }),
    // Sub tokens naming other resources are implicit dependencies.
    ...collectSubTokens(decl.properties).filter((token) => {
      return logicalIds.has(token);
    }),
    ...(args.dependsOn ? (decl.depends_on ?? []) : []),
  ];
  return new Set(
    named.filter((dep) => {
      return dep !== args.logicalId;
    })
  );
};

/** `dependsOn: false` keeps only the resources a declaration's properties read. */
export const buildDependencyGraph = (
  template: FormationTemplate,
  { dependsOn }: { dependsOn: boolean } = { dependsOn: true }
): Map<string, Set<string>> => {
  const logicalIds = new Set(Object.keys(template.resources));
  return new Map(
    Object.entries(template.resources).map(([logicalId, decl]) => {
      return [
        logicalId,
        dependenciesOf({ logicalId, decl, logicalIds, dependsOn }),
      ];
    })
  );
};

const dagOf = (graph: Map<string, Set<string>>): Dag => {
  return {
    keys: [...graph.keys()],
    sourcesOf: (key) => {
      // Stryker disable next-line ArrayDeclaration: every key is the graph's own, so the fallback is never read.
      return [...(graph.get(key) ?? [])];
    },
  };
};

/**
 * Dependencies before dependents, in declaration order within a level; null
 * when the graph has a cycle.
 */
export const topologicalSort = (
  graph: Map<string, Set<string>>
): string[] | null => {
  const { waves, cycles } = topologicalWaves(dagOf(graph));
  return cycles.length > 0 ? null : waves.flat();
};

/** Each dependency cycle's resources, in declaration order. */
export const dependencyCycles = (
  graph: Map<string, Set<string>>
): string[][] => {
  return topologicalWaves(dagOf(graph)).cycles;
};
