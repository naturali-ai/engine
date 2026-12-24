import type { ValidationError } from './formationsTypes';

type PseudoParameterScope = { projectPublicId: string };

/**
 * Values a template reads without declaring them, filled from where the
 * formation deploys. Each name is reserved: a template may not declare it.
 */
const PSEUDO_PARAMETERS = {
  ProjectId: (scope: PseudoParameterScope) => {
    return scope.projectPublicId;
  },
} satisfies Record<string, (scope: PseudoParameterScope) => unknown>;

export const PSEUDO_PARAMETER_NAMES: ReadonlySet<string> = new Set(
  Object.keys(PSEUDO_PARAMETERS)
);

/** Each pseudo-parameter's value for a deploy into the project `projectPublicId`. */
export const pseudoParameterValues = (
  args: PseudoParameterScope
): Map<string, unknown> => {
  return new Map(
    Object.entries(PSEUDO_PARAMETERS).map(([name, value]) => {
      return [name, value(args)];
    })
  );
};

/** A declared parameter named like a pseudo-parameter, refused. */
export const reservedParameterErrors = (args: {
  declaredNames: Iterable<string>;
}): ValidationError[] => {
  return [...args.declaredNames]
    .filter((name) => {
      return PSEUDO_PARAMETER_NAMES.has(name);
    })
    .map((name) => {
      return {
        path: `parameters.${name}`,
        message: `'${name}' is a reserved pseudo-parameter name and cannot be declared`,
      };
    });
};
