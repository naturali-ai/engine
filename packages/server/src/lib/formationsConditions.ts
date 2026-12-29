import { isDeepStrictEqual } from 'node:util';

import { DomainError } from 'src/errors';

import { intrinsicKind } from './formationIntrinsics';
import {
  collectParamRefs,
  parseRefAttr,
  resolveWorkingTemplate,
} from './formationsHelpers';
import { resolveEach } from './formationsParameters';
import type {
  FormationTemplate,
  ResourceDeclaration,
  ValidationError,
} from './formationsTypes';
import { isPlainObject } from './plainObject';
import { MASKED_PARAMETER_VALUE } from './sensitivePlaceholder';

/**
 * A template's `conditions` name boolean expressions over its parameters; a
 * resource whose `condition` is false is left out of the deploy, with every
 * list entry and output that names it. The stored template keeps them all, so
 * a later deploy whose parameters make the condition true creates them.
 */

export type Expression = Record<string, unknown>;

export const OPERATORS = ['equals', 'not', 'and', 'or', 'condition'] as const;

const SUB_TOKEN_RE = /\$\{([^}]+)\}/g;

export const operatorOf = (expression: unknown): string | null => {
  if (!isPlainObject(expression)) return null;
  const keys = Object.keys(expression);
  return keys.length === 1 ? keys[0] : null;
};

// Read only once `missingParameter` found every operand's value.
const operandValue = (args: {
  operand: unknown;
  values: Map<string, unknown>;
}): unknown => {
  return intrinsicKind(args.operand) === 'param'
    ? args.values.get((args.operand as { param: string }).param)
    : args.operand;
};

/** A parameter a condition reads that has no value in this deploy. */
const missingParameter = (args: {
  conditions: Record<string, unknown>;
  values: Map<string, unknown>;
}): string | undefined => {
  return collectParamRefs(args.conditions).find((name) => {
    return !args.values.has(name);
  });
};

// Validation has checked every expression, so each operator holds its shape.
const evaluate = (args: {
  expression: unknown;
  conditions: Record<string, unknown>;
  values: Map<string, unknown>;
}): boolean => {
  const operator = operatorOf(args.expression) ?? '';
  const value = (args.expression as Expression)[operator];
  const run = (expression: unknown) => {
    return evaluate({ ...args, expression });
  };
  const list = Array.isArray(value) ? value : [];
  if (operator === 'condition') return run(args.conditions[String(value)]);
  if (operator === 'not') return !run(value);
  if (operator === 'and') return list.every(run);
  if (operator === 'or') return list.some(run);
  const [left, right] = list.map((operand) => {
    return operandValue({ operand, values: args.values });
  });
  return isDeepStrictEqual(left, right);
};

/** Every logical id a value names: by `ref`, `srn`, `ref_attr` or a `sub` token. */
const namedIds = (value: unknown): string[] => {
  const kind = intrinsicKind(value);
  if (kind === 'ref' || kind === 'srn') {
    return [(value as Record<string, string>)[kind]];
  }
  if (kind === 'ref_attr') {
    const target = parseRefAttr((value as { ref_attr: string }).ref_attr);
    return target ? [target.logicalId] : [];
  }
  if (kind === 'sub') {
    return [...(value as { sub: string }).sub.matchAll(SUB_TOKEN_RE)].map(
      (match) => {
        return match[1];
      }
    );
  }
  return [];
};

const deepNamedIds = (value: unknown): string[] => {
  if (intrinsicKind(value) !== null) return namedIds(value);
  if (Array.isArray(value)) return value.flatMap(deepNamedIds);
  return isPlainObject(value) ? Object.values(value).flatMap(deepNamedIds) : [];
};

const DROPPED = Symbol('dropped');

/**
 * `value` without the list entries that name a left-out resource; `DROPPED`
 * when it names one outside any list, for its holder to drop or refuse.
 */
const pruned = (value: unknown, leftOut: Set<string>): unknown => {
  if (intrinsicKind(value) !== null) {
    return namedIds(value).some((id) => {
      return leftOut.has(id);
    })
      ? DROPPED
      : value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        return pruned(item, leftOut);
      })
      .filter((item) => {
        return item !== DROPPED;
      });
  }
  if (!isPlainObject(value)) return value;
  const entries = Object.entries(value).map(([key, item]) => {
    return [key, pruned(item, leftOut)] as const;
  });
  return entries.some(([, item]) => {
    return item === DROPPED;
  })
    ? DROPPED
    : Object.fromEntries(entries);
};

/** The parameter values a condition reads: this deploy's, else the last deploy's. */
const valuesOf = (args: {
  template: FormationTemplate;
  parameters?: Record<string, string>;
  previous?: Record<string, string> | null;
}): ReturnType<typeof resolveEach> => {
  const kept = Object.entries(args.previous ?? {}).filter(([name, value]) => {
    const decl = args.template.parameters?.[name];
    return (
      decl?.use_previous_value === true &&
      !decl.no_echo &&
      // Recorded masked, so a later deploy could not read it.
      value !== MASKED_PARAMETER_VALUE &&
      args.parameters?.[name] === undefined
    );
  });
  return resolveEach(args.template, {
    ...Object.fromEntries(kept),
    ...args.parameters,
  });
};

export type LeftOutResource = { logicalId: string; condition: string };

/** The resources the conditions leave out, or why they cannot be evaluated. */
const leftOutOutcome = (args: {
  template: FormationTemplate;
  parameters?: Record<string, string>;
  previous?: Record<string, string> | null;
}): { leftOut: LeftOutResource[] } | { problem: string } => {
  const conditions = args.template.conditions ?? {};
  const { resolved: values, errors } = valuesOf(args);
  if (errors.length > 0) return { problem: errors[0].message };
  const missing = missingParameter({ conditions, values });
  if (missing !== undefined) {
    return {
      problem: `A condition reads parameter '${missing}', which has no value in this deploy: supply it or give it a default.`,
    };
  }
  const held = new Map<string, boolean>();
  const holds = (name: string): boolean => {
    const known = held.get(name);
    if (known !== undefined) return known;
    const value = evaluate({
      expression: conditions[name],
      conditions,
      values,
    });
    held.set(name, value);
    return value;
  };
  return {
    leftOut: Object.entries(args.template.resources).flatMap(
      ([logicalId, decl]) => {
        return decl.condition !== undefined && !holds(decl.condition)
          ? [{ logicalId, condition: decl.condition }]
          : [];
      }
    ),
  };
};

/** A kept declaration without its `condition` and what names a left-out resource. */
const keptDeclaration = (args: {
  logicalId: string;
  decl: ResourceDeclaration;
  leftOut: LeftOutResource[];
  ids: Set<string>;
}): ResourceDeclaration => {
  const { condition: _condition, ...rest } = args.decl;
  const properties = pruned(rest.properties, args.ids);
  if (properties === DROPPED) {
    const named = new Set(deepNamedIds(rest.properties));
    const culprit =
      args.leftOut.find((entry) => {
        return named.has(entry.logicalId);
      }) ?? args.leftOut[0];
    throw new DomainError(
      'VALIDATION_FAILED',
      `Resource '${args.logicalId}' references '${culprit.logicalId}', which condition '${culprit.condition}' leaves out: give '${args.logicalId}' the same condition, or name it in a list.`,
      { logical_id: args.logicalId, left_out: culprit.logicalId }
    );
  }
  const dependsOn = rest.depends_on?.filter((dep) => {
    return !args.ids.has(dep);
  });
  return {
    ...rest,
    properties: properties as Record<string, unknown>,
    ...(dependsOn ? { depends_on: dependsOn } : {}),
  };
};

/**
 * The template a deploy applies: without `conditions`, each resource's
 * `condition`, the resources a false condition guards, and every list entry,
 * `depends_on` entry and output naming one. Any other reference to a left-out
 * resource is `400 VALIDATION_FAILED`: give its holder the same condition.
 */
export const applyFormationConditions = (args: {
  template: FormationTemplate;
  parameters?: Record<string, string>;
  /** The last successful deploy's `resolved_parameters`. */
  previous?: Record<string, string> | null;
}): { template: FormationTemplate; leftOut: LeftOutResource[] } => {
  const { template } = args;
  const guarded = Object.values(template.resources).some((decl) => {
    return decl.condition !== undefined;
  });
  if (template.conditions === undefined && !guarded) {
    return { template, leftOut: [] };
  }
  const outcome = leftOutOutcome(args);
  if ('problem' in outcome) {
    throw new DomainError('VALIDATION_FAILED', outcome.problem);
  }
  const { leftOut } = outcome;
  const ids = new Set(
    leftOut.map((entry) => {
      return entry.logicalId;
    })
  );
  const resources = Object.fromEntries(
    Object.entries(template.resources).flatMap(([logicalId, decl]) => {
      return ids.has(logicalId)
        ? []
        : [[logicalId, keptDeclaration({ logicalId, decl, leftOut, ids })]];
    })
  );
  const { conditions: _conditions, outputs, ...rest } = template;
  return {
    template: {
      ...rest,
      resources,
      ...(outputs === undefined
        ? {}
        : {
            outputs: Object.fromEntries(
              Object.entries(outputs).filter(([, value]) => {
                return pruned(value, ids) !== DROPPED;
              })
            ),
          }),
    },
    leftOut,
  };
};

/**
 * What `validate` says of a template's conditions, as warnings: each resource
 * a false condition leaves out with these parameters (or the defaults), or
 * why a condition cannot be evaluated without more of them.
 */
export const leftOutWarnings = (args: {
  template: FormationTemplate;
  parameters?: Record<string, string>;
}): ValidationError[] => {
  const guarded = Object.values(args.template.resources).some((decl) => {
    return decl.condition !== undefined;
  });
  if (!guarded) return [];
  const outcome = leftOutOutcome(args);
  if ('problem' in outcome) {
    return [{ path: 'conditions', message: outcome.problem }];
  }
  return outcome.leftOut.map((entry) => {
    return {
      path: `resources.${entry.logicalId}`,
      message: `Condition '${entry.condition}' leaves '${entry.logicalId}' out of a deploy with these parameters`,
    };
  });
};

/**
 * What an apply writes: the resources the conditions hold true, with
 * parameters resolved. The stored template keeps every condition.
 */
export const deployedWorkingTemplate = (args: {
  template: FormationTemplate;
  parameters?: Record<string, string>;
  previous?: Record<string, string> | null;
  projectPublicId: string;
}): FormationTemplate => {
  return resolveWorkingTemplate({
    template: applyFormationConditions(args).template,
    parameters: args.parameters,
    projectPublicId: args.projectPublicId,
  });
};
