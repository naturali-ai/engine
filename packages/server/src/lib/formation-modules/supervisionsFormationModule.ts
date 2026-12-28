import { isParam } from '../formationsHelpers';
import {
  formationFailure,
  type FormationModule,
  type ParameterDeclaration,
} from '../formationsTypes';
import { findProjectPublicId } from '../projects';
import {
  assertSupervisionUnchanged,
  closeRefusal,
  closeSupervision,
  configFrom,
  createDeclaredSupervision,
  refusedInSilence,
} from '../supervisionDeploy';
import { getSupervision } from '../supervisions';
import { defineFormationModule } from './defineFormationModule';

type Declared = Pick<
  Parameters<typeof createDeclaredSupervision>[0],
  'config' | 'kind'
>;

/** Whether the template only names the value, and no deploy records it. */
const isNeverKept = (args: {
  value: unknown;
  parameters: Record<string, ParameterDeclaration>;
}): boolean => {
  if (!isParam(args.value)) return false;
  const parameter = args.parameters[args.value.param];
  return (
    parameter?.type === 'string' &&
    parameter.no_echo === true &&
    parameter.default === undefined &&
    !parameter.use_previous_value
  );
};

const supervisions = defineFormationModule({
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
    if (isNeverKept({ value: config, parameters })) return;
    errors.push({
      path: `${basePath}.config`,
      message:
        'The formation keeps nothing of a config: declare it as `{ "param": … }`, of a `string` parameter with `no_echo: true` and neither `default` nor `use_previous_value`, and send its JSON.',
    });
  },

  asAdmitted: (properties) => {
    const { config } = properties as Declared;
    return { ...properties, config: configFrom(config) };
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
    const { kind, config } = properties as Pick<Declared, 'kind'> &
      Partial<Declared>;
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

export const supervisionsFormationModule: FormationModule = {
  ...supervisions,
  create: (args) => {
    return refusedInSilence(() => {
      return supervisions.create(args);
    });
  },
};
