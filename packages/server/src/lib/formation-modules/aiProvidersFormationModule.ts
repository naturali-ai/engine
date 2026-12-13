import type { AiProviderSlug } from '@naturali/engine-postgresdb';

import {
  configCredentialError,
  redactAiProviderSecrets,
} from '../aiProviderConfigSecrets';
import { assertAiProviderConfig } from '../aiProviderConfigValidation';
import { deleteAiProvider } from '../aiProviderDeletion';
import {
  assertModelAliases,
  assertModelOffered,
  type ModelAliases,
} from '../aiProviderModelAliases';
import {
  createAiProvider,
  getAiProvider,
  updateAiProvider,
} from '../aiProviders';
import { lookupSecretInternalId } from '../formationLookups';
import type { ValidationError } from '../formationsTypes';
import { assertModelInputLimits, type ModelInputLimits } from '../inputLimits';
import {
  assertModelInputModalities,
  type ModelInputModalities,
} from '../inputModalityGate';
import {
  toNullableObject,
  toNullableString,
  toOptionalBoolean,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { SECRET_USE_ACTION } from '../secretUse';
import { defineFormationModule } from './defineFormationModule';
import { isObjectRecord } from './formationSpecLoader';
import { pushWriteCheckErrors } from './formationWriteCheck';

/** The model declarations `createAiProvider` checks before it reads the project. */
const pushModelDeclarationErrors = (args: {
  properties: Record<string, unknown>;
  basePath: string;
  errors: ValidationError[];
}): void => {
  const { properties } = args;
  pushWriteCheckErrors({
    ...args,
    fields: ['model_aliases'],
    check: () => {
      assertModelAliases(properties.model_aliases);
    },
  });
  pushWriteCheckErrors({
    ...args,
    fields: ['model_input_modalities'],
    check: () => {
      assertModelInputModalities(properties.model_input_modalities);
    },
  });
  pushWriteCheckErrors({
    ...args,
    fields: ['model_input_limits'],
    check: () => {
      assertModelInputLimits(properties.model_input_limits);
    },
  });
  if (typeof properties.default_model !== 'string') return;
  const defaultModel = properties.default_model;
  pushWriteCheckErrors({
    ...args,
    fields: ['default_model', 'model_aliases', 'model_aliases_only'],
    check: () => {
      assertModelOffered({
        aiProvider: {
          modelAliases:
            (toNullableObject(properties.model_aliases) as ModelAliases) ??
            null,
          modelAliasesOnly:
            toOptionalBoolean(properties.model_aliases_only) ?? false,
        },
        model: defaultModel,
      });
    },
  });
};

export const aiProvidersFormationModule = defineFormationModule({
  resourceType: 'ai_provider',
  authorization: {
    srnResourceType: 'ai_provider',
    create: 'ai-providers:CreateAiProvider',
    update: 'ai-providers:UpdateAiProvider',
    delete: 'ai-providers:DeleteAiProvider',
    references: (properties) => {
      if (!isObjectRecord(properties)) return [];
      const { secret_id: secretId, base_url: baseUrl } = properties;
      if (typeof secretId !== 'string' || typeof baseUrl !== 'string') {
        return [];
      }
      if (secretId === '' || baseUrl === '') return [];
      return [
        {
          action: SECRET_USE_ACTION,
          srnResourceType: 'secret',
          resourceId: secretId,
        },
      ];
    },
  },
  propertiesLabel: 'AI provider',

  // Refused at validation so neither a plan nor `lastAppliedProperties` ever
  // holds the credential.
  extraChecks: (args) => {
    const { properties, basePath, errors } = args;
    const error = configCredentialError(properties.config);
    if (error) {
      errors.push({
        path: `${basePath}.${error.field}`,
        message: error.message,
      });
    } else {
      pushWriteCheckErrors({
        ...args,
        fields: ['provider', 'base_url', 'config'],
        check: () => {
          assertAiProviderConfig({
            provider: properties.provider as AiProviderSlug,
            baseUrl: toOptionalString(properties.base_url),
            config: toNullableObject(properties.config) as
              Record<string, unknown> | null | undefined,
          });
        },
      });
    }
    pushModelDeclarationErrors(args);
  },

  create: async ({ properties, projectId, actor }) => {
    const secretPublicId = toNullableString(properties.secret_id);
    const secretId = secretPublicId
      ? await lookupSecretInternalId({ publicId: secretPublicId, projectId })
      : undefined;

    return createAiProvider({
      projectId,
      secretId,
      name: properties.name as string,
      provider: properties.provider as AiProviderSlug,
      defaultModel: properties.default_model as string,
      baseUrl: toOptionalString(properties.base_url),
      config:
        (toNullableObject(properties.config) as Record<string, unknown>) ??
        undefined,
      modelAliases:
        (toNullableObject(properties.model_aliases) as ModelAliases) ??
        undefined,
      modelAliasesOnly: toOptionalBoolean(properties.model_aliases_only),
      modelInputModalities:
        (toNullableObject(
          properties.model_input_modalities
        ) as ModelInputModalities) ?? undefined,
      modelInputLimits:
        (toNullableObject(properties.model_input_limits) as ModelInputLimits) ??
        undefined,
      requirePricedModel: toOptionalBoolean(properties.require_priced_model),
      isAllowed: actor.isAllowed,
    });
  },

  update: async ({ properties, physicalResourceId, projectId, actor }) => {
    const secretPublicId = toNullableString(properties.secret_id);
    const secretId =
      secretPublicId === null
        ? null
        : secretPublicId
          ? await lookupSecretInternalId({
              publicId: secretPublicId,
              projectId,
            })
          : undefined;

    await updateAiProvider({
      id: physicalResourceId,
      secretId,
      name: toOptionalString(properties.name),
      provider: toOptionalString(properties.provider) as
        AiProviderSlug | undefined,
      defaultModel: toOptionalString(properties.default_model),
      baseUrl: toNullableString(properties.base_url),
      config: toNullableObject(properties.config) as
        Record<string, unknown> | null | undefined,
      modelAliases: toNullableObject(properties.model_aliases) as
        ModelAliases | null | undefined,
      modelAliasesOnly: toOptionalBoolean(properties.model_aliases_only),
      modelInputModalities: toNullableObject(
        properties.model_input_modalities
      ) as ModelInputModalities | null | undefined,
      modelInputLimits: toNullableObject(properties.model_input_limits) as
        ModelInputLimits | null | undefined,
      requirePricedModel: toOptionalBoolean(properties.require_priced_model),
      isAllowed: actor.isAllowed,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteAiProvider({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getAiProvider({ id: physicalResourceId });
  },

  maskCredentials: redactAiProviderSecrets,
});
