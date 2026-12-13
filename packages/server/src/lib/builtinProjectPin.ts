/**
 * The project every `builtin` action runs in, native or added by the
 * deployment, on the generation path and the direct call path alike: its
 * tool's own. A bearer spanning several projects is ordinary, so left to the
 * model or a preset `project_id` would move the call; it is hidden from the
 * model's schema and pinned over the presets, and a value naming another
 * project is refused rather than overridden.
 */
import { DomainError } from '../errors';
import { isPlainObject } from './plainObject';

const PROJECT_PARAMETER = 'project_id';

const refusal = (args: {
  source: 'preset' | 'argument';
  projectPublicId: string;
}): DomainError => {
  return new DomainError(
    'BUILTIN_PROJECT_MISMATCH',
    `A builtin action runs in its tool's project '${args.projectPublicId}': the ${args.source} \`project_id\` names another.`,
    {
      field: PROJECT_PARAMETER,
      source: args.source,
      tool_project_id: args.projectPublicId,
    }
  );
};

const assertSameProject = (args: {
  source: 'preset' | 'argument';
  bag: unknown;
  projectPublicId: string;
}): void => {
  if (!isPlainObject(args.bag) || !Object.hasOwn(args.bag, PROJECT_PARAMETER)) {
    return;
  }
  if (args.bag[PROJECT_PARAMETER] !== args.projectPublicId) {
    throw refusal({
      source: args.source,
      projectPublicId: args.projectPublicId,
    });
  }
};

/**
 * The parameters pinned over a builtin action's presets: `project_id`, the
 * tool's project. Given the call's resolved presets and its input, refuses
 * either naming another project. Only the keys an action declares reach it,
 * so the pin is inert on an action that names no project.
 */
export const pinBuiltinProject = (args: {
  projectPublicId: string;
  presetParameters?: object | null;
  input?: unknown;
}): Record<string, string> => {
  assertSameProject({
    source: 'preset',
    bag: args.presetParameters,
    projectPublicId: args.projectPublicId,
  });
  assertSameProject({
    source: 'argument',
    bag: args.input,
    projectPublicId: args.projectPublicId,
  });
  return { [PROJECT_PARAMETER]: args.projectPublicId };
};
