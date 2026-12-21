import { intrinsicKind } from './formationIntrinsics';
import { type Expression, operatorOf, OPERATORS } from './formationsConditions';
import type { ValidationError } from './formationsTypes';
import { isPlainObject } from './plainObject';

/** The static checks of a template's `conditions` (`formationsConditions.ts`). */

const operandErrors = (args: {
  operand: unknown;
  parameters: Record<string, unknown>;
}): string[] => {
  const { operand, parameters } = args;
  if (intrinsicKind(operand) !== 'param') {
    return isPlainObject(operand) || Array.isArray(operand)
      ? ['an `equals` operand is a literal or `{ param }`']
      : [];
  }
  const name = (operand as { param: string }).param;
  const decl = parameters[name];
  if (!isPlainObject(decl)) return [`reads undeclared parameter '${name}'`];
  return decl.no_echo === true
    ? [`reads no_echo parameter '${name}', whose value is never recorded`]
    : [];
};

type ExpressionCheck = (args: {
  value: unknown;
  operator: string;
  names: Set<string>;
  parameters: Record<string, unknown>;
  nested: (item: unknown) => string[];
}) => string[];

const listCheck: ExpressionCheck = ({ value, operator, nested }) => {
  return Array.isArray(value) && value.length > 0
    ? value.flatMap(nested)
    : [`\`${operator}\` takes a non-empty list`];
};

const EXPRESSION_CHECKS: Record<(typeof OPERATORS)[number], ExpressionCheck> = {
  condition: ({ value, names }) => {
    return typeof value === 'string' && names.has(value)
      ? []
      : [`names an undeclared condition ${JSON.stringify(value)}`];
  },
  not: ({ value, nested }) => {
    return nested(value);
  },
  and: listCheck,
  or: listCheck,
  equals: ({ value, parameters }) => {
    if (!Array.isArray(value) || value.length !== 2) {
      return ['`equals` takes two operands'];
    }
    return value.flatMap((operand: unknown) => {
      return operandErrors({ operand, parameters });
    });
  },
};

const isOperator = (key: string | null): key is (typeof OPERATORS)[number] => {
  return key !== null && (OPERATORS as readonly string[]).includes(key);
};

const expressionErrors = (args: {
  expression: unknown;
  names: Set<string>;
  parameters: Record<string, unknown>;
}): string[] => {
  const operator = operatorOf(args.expression);
  if (!isOperator(operator)) {
    return [`must be one object of: ${OPERATORS.join(', ')}`];
  }
  return EXPRESSION_CHECKS[operator]({
    value: (args.expression as Expression)[operator],
    operator,
    names: args.names,
    parameters: args.parameters,
    nested: (item) => {
      return expressionErrors({ ...args, expression: item });
    },
  });
};

const referencedConditions = (expression: unknown): string[] => {
  const operator = operatorOf(expression);
  if (!operator) return [];
  const value = (expression as Expression)[operator];
  if (operator === 'condition') return typeof value === 'string' ? [value] : [];
  if (operator === 'not') return referencedConditions(value);
  return Array.isArray(value) ? value.flatMap(referencedConditions) : [];
};

const cycleOf = (conditions: Record<string, unknown>): string[] | null => {
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (name: string, path: string[]): string[] | null => {
    if (done.has(name)) return null;
    if (visiting.has(name)) return [...path, name];
    visiting.add(name);
    for (const next of referencedConditions(conditions[name])) {
      if (!Object.hasOwn(conditions, next)) continue;
      const cycle = visit(next, [...path, name]);
      if (cycle) return cycle;
    }
    visiting.delete(name);
    done.add(name);
    return null;
  };
  for (const name of Object.keys(conditions)) {
    const cycle = visit(name, []);
    if (cycle) return cycle;
  }
  return null;
};

const resourceConditionErrors = (args: {
  resources: Record<string, unknown>;
  names: Set<string>;
}): ValidationError[] => {
  return Object.entries(args.resources).flatMap(([logicalId, decl]) => {
    const condition: unknown = isPlainObject(decl) ? decl.condition : undefined;
    if (
      condition === undefined ||
      (typeof condition === 'string' && args.names.has(condition))
    ) {
      return [];
    }
    return [
      {
        path: `resources.${logicalId}.condition`,
        message: "`condition` must name one of the template's conditions",
      },
    ];
  });
};

/** What a template's `conditions` and each resource's `condition` break. */
export const conditionErrors = (args: {
  template: Record<string, unknown>;
}): ValidationError[] => {
  const { template } = args;
  const raw: unknown = template.conditions ?? {};
  if (!isPlainObject(raw)) {
    return [{ path: 'conditions', message: '`conditions` must be an object' }];
  }
  const parameters = isPlainObject(template.parameters)
    ? template.parameters
    : {};
  const names = new Set(Object.keys(raw));
  const errors = Object.entries(raw).flatMap(([name, expression]) => {
    return expressionErrors({ expression, names, parameters }).map(
      (message) => {
        return {
          path: `conditions.${name}`,
          message: `Condition '${name}' ${message}`,
        };
      }
    );
  });
  const cycle = cycleOf(raw);
  if (cycle) {
    errors.push({
      path: 'conditions',
      message: `Conditions reference each other in a cycle: ${cycle.join(' → ')}`,
    });
  }
  return [
    ...errors,
    ...resourceConditionErrors({
      resources: isPlainObject(template.resources) ? template.resources : {},
      names,
    }),
  ];
};
