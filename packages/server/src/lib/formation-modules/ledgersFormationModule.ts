import { DomainError } from '../../errors';
import {
  createLedger,
  deleteLedger,
  getLedger,
  updateLedger,
} from '../ledgers';
import { parseMetadataBag } from '../metadataBag';
import {
  toNullableString,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

/** `unit` and `scale` are fixed at create: every stored amount reads by them. */
const assertShapeKept = async (args: {
  id: string;
  properties: Record<string, unknown>;
}) => {
  const stored = await getLedger({ id: args.id });
  for (const field of ['unit', 'scale'] as const) {
    const declared = args.properties[field];
    if (declared !== undefined && declared !== stored[field]) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `${field} is immutable: ledger '${args.id}' has ${field} ${stored[field]}.`,
        { field }
      );
    }
  }
};

export const ledgersFormationModule = defineFormationModule({
  resourceType: 'ledger',
  authorization: {
    srnResourceType: 'ledger',
    create: 'ledgers:CreateLedger',
    update: 'ledgers:UpdateLedger',
    delete: 'ledgers:DeleteLedger',
  },

  extraChecks: (args) => {
    pushWriteCheckErrors({
      ...args,
      fields: ['metadata'],
      check: () => {
        parseMetadataBag(args.properties.metadata ?? undefined);
      },
    });
  },

  create: ({ properties, projectId }) => {
    return createLedger({
      projectId,
      name: properties.name as string,
      unit: properties.unit as string,
      scale: properties.scale as number,
      description: toNullableString(properties.description),
      metadata: properties.metadata,
    });
  },

  update: async ({ properties, physicalResourceId }) => {
    await assertShapeKept({ id: physicalResourceId, properties });
    await updateLedger({
      id: physicalResourceId,
      name: toOptionalString(properties.name),
      description: toNullableString(properties.description) ?? null,
      metadata: properties.metadata ?? null,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteLedger({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getLedger({ id: physicalResourceId });
  },
});
