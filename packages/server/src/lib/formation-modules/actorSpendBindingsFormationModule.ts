import { DomainError } from '../../errors';
import {
  createActorSpendBinding,
  deleteActorSpendBinding,
  getActorSpendBinding,
  updateActorSpendBinding,
} from '../actorSpendBindings';
import {
  toNullableString,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';

const declaredLedgerId = (properties: Record<string, unknown>): unknown => {
  const payer = properties.payer;
  return typeof payer === 'object' && payer !== null && 'ledger_id' in payer
    ? payer.ledger_id
    : undefined;
};

/** `payer` is fixed at create: every actor account lives in its ledger. */
const assertPayerKept = async (args: {
  id: string;
  properties: Record<string, unknown>;
}) => {
  const declared = declaredLedgerId(args.properties);
  if (declared === undefined) return;
  const stored = await getActorSpendBinding({ id: args.id });
  if (declared !== stored.payer.ledger_id) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `payer.ledger_id is immutable: actor spend binding '${args.id}' pays from ledger ${stored.payer.ledger_id}.`,
      { field: 'payer.ledger_id' }
    );
  }
};

export const actorSpendBindingsFormationModule = defineFormationModule({
  resourceType: 'actor_spend_binding',
  authorization: {
    srnResourceType: 'actor_spend_binding',
    create: 'actor-spend-bindings:CreateActorSpendBinding',
    update: 'actor-spend-bindings:UpdateActorSpendBinding',
    delete: 'actor-spend-bindings:DeleteActorSpendBinding',
  },

  create: ({ properties, projectId }) => {
    return createActorSpendBinding({
      projectId,
      ledgerId: String(declaredLedgerId(properties)),
      to: properties.to as string,
      unitsPerUsd: properties.units_per_usd,
      refuseAt: properties.refuse_at,
      description: toNullableString(properties.description),
    });
  },

  update: async ({ properties, physicalResourceId }) => {
    await assertPayerKept({ id: physicalResourceId, properties });
    await updateActorSpendBinding({
      id: physicalResourceId,
      to: toOptionalString(properties.to),
      unitsPerUsd: properties.units_per_usd,
      refuseAt: properties.refuse_at ?? 'at_floor',
      description: toNullableString(properties.description) ?? null,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteActorSpendBinding({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getActorSpendBinding({ id: physicalResourceId });
  },

  read: (binding) => {
    return {
      payer: { ledger_id: binding.payer.ledger_id },
      to: binding.to,
      units_per_usd: binding.units_per_usd,
      refuse_at: binding.refuse_at,
      description: binding.description,
    };
  },
});
