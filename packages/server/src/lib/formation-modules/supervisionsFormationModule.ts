import { intrinsicKind, type ParamExpression } from '../formationIntrinsics';
import {
  formationFailure,
  type ParameterDeclaration,
  type ValidationError,
} from '../formationsTypes';
import { findProjectPublicId } from '../projects';
import {
  assertSupervisionUnchanged,
  closeRefusal,
  closeSupervision,
  createDeclaredSupervision,
} from '../supervisionDeploy';
import { getSupervision } from '../supervisions';
import { defineFormationModule } from './defineFormationModule';
import { isObjectRecord } from './formationSpecLoader';

type Declared = Pick<
  Parameters<typeof createDeclaredSupervision>[0],
  'config' | 'kind'
>;

type DeclaredParameters = Record<string, ParameterDeclaration>;

/** Whether the value is only named here, and what it resolves to never kept. */
const isOnlyNamed = (args: {
  value: unknown;
  parameters: DeclaredParameters;
}): boolean => {
  const intrinsic = intrinsicKind(args.value);
  if (intrinsic === null || intrinsic === 'sub') return false;
  if (intrinsic !== 'param') return true;
  const { param } = args.value as ParamExpression;
  const { no_echo, ...rest } = args.parameters[param] ?? {};
  return (
    no_echo === true && rest.default === undefined && !rest.use_previous_value
  );
};

/** What the template would keep by itself, where no erasure reaches. */
const keptValues = (args: {
  value: unknown;
  path: string;
  parameters: DeclaredParameters;
}): ValidationError[] => {
  const { value, path, parameters } = args;
  if (isOnlyNamed(args)) return [];
  const holds = Array.isArray(value) || isObjectRecord(value);
  if (holds && !intrinsicKind(value)) {
    return Object.entries(value).flatMap(([key, item]) => {
      const at = Array.isArray(value) ? `[${key}]` : `.${key}`;
      return keptValues({ value: item, path: `${path}${at}`, parameters });
    });
  }
  return [
    {
      path,
      message:
        'The formation keeps no value of a config: read it from a parameter with `no_echo: true` and neither `default` nor `use_previous_value`, or from a resource by `ref`, `srn` or `ref_attr`.',
    },
  ];
};

export const supervisionsFormationModule = defineFormationModule({
  resourceType: 'supervision',
  // It never changes: an update compares, a delete closes it.
  authorization: {
    srnResourceType: 'supervision',
    create: 'supervisions:CreateSupervision',
    update: 'supervisions:GetSupervision',
    delete: 'supervisions:SubmitSupervisionEvent',
  },

  templateChecks: ({ properties, basePath, parameters, errors }) => {
    const { config } = properties;
    if (parameters === null || config === undefined) return;
    const path = `${basePath}.config`;
    errors.push(...keptValues({ value: config, path, parameters }));
  },

  create: async ({ properties, projectId, actor }) => {
    const { kind, config } = properties as Declared;
    return createDeclaredSupervision({
      projectId,
      projectPublicId: await findProjectPublicId({ id: projectId }),
      creator: await actor.sender(),
      kind,
      config,
    });
  },

  update: ({ properties, physicalResourceId }) => {
    const { kind, config } = properties as Declared;
    return assertSupervisionUnchanged({ id: physicalResourceId, kind, config });
  },

  remove: async ({ physicalResourceId, actor }) => {
    const sender = await actor.sender();
    return closeSupervision({ id: physicalResourceId, sender });
  },

  deletionBlocker: async (args) => {
    const refusal = await closeRefusal({
      id: args.physicalResourceId,
      sender: await args.sender(),
    });
    return refusal && formationFailure(refusal);
  },

  fetch: ({ physicalResourceId }) => {
    return getSupervision(physicalResourceId);
  },

  // The config is left out: a plan has no use for what it may not show.
  read: ({ kind }) => {
    return { kind: { key: kind.key, version: kind.version } };
  },

  writeOnlyProperties: ['config'],
});
