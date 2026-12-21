/**
 * Values a template reads without declaring them, filled from where the
 * formation deploys. A declared parameter of the same name takes their place.
 */
export const PSEUDO_PARAMETER_NAMES: ReadonlySet<string> = new Set([
  'ProjectId',
]);

/** Each pseudo-parameter's value for a deploy into the project `projectPublicId`. */
export const pseudoParameterValues = (args: {
  projectPublicId: string;
}): Map<string, unknown> => {
  return new Map([['ProjectId', args.projectPublicId]]);
};
