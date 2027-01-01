import { createQuota, deleteQuota, getQuota, updateQuota } from '../quotas';
import { validateQuotaShape } from '../quotaShape';
import {
  toNullableNumber,
  toNullableString,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

export const quotasFormationModule = defineFormationModule({
  resourceType: 'quota',
  authorization: {
    srnResourceType: 'quota',
    create: 'quotas:CreateQuota',
    update: 'quotas:UpdateQuota',
    delete: 'quotas:DeleteQuota',
  },

  extraChecks: (args) => {
    const { properties } = args;
    const required = [
      properties.scope,
      properties.metric,
      properties.window,
      properties.limit,
    ];
    if (required.includes(undefined)) return;
    pushWriteCheckErrors({
      ...args,
      fields: [
        'scope',
        'metric',
        'window',
        'mode',
        'limit',
        'on_unpriced',
        'meter_type',
        'unit',
        'per_key',
        'count_searches',
        'provider_system_tags',
        'exclude_provider_system_tags',
      ],
      check: () => {
        return validateQuotaShape({
          scope: properties.scope,
          metric: properties.metric,
          window: properties.window,
          mode: toOptionalString(properties.mode) ?? 'enforce',
          limit: properties.limit,
          onUnpriced: toOptionalString(properties.on_unpriced),
          meterType: toOptionalString(properties.meter_type),
          unit: toOptionalString(properties.unit),
          perKey: properties.per_key,
          countSearches: properties.count_searches,
          providerSystemTags: properties.provider_system_tags,
          excludeProviderSystemTags: properties.exclude_provider_system_tags,
        });
      },
    });
  },

  create: ({ properties, projectId }) => {
    return createQuota({
      projectId,
      scope: properties.scope as string,
      scopeRef: toNullableString(properties.scope_ref) ?? undefined,
      metric: properties.metric as string,
      window: properties.window as string,
      limit: properties.limit,
      mode: toOptionalString(properties.mode) ?? undefined,
      onUnpriced: toOptionalString(properties.on_unpriced) ?? undefined,
      meterType: toOptionalString(properties.meter_type) ?? undefined,
      unit: toOptionalString(properties.unit),
      perKey: properties.per_key,
      countSearches: properties.count_searches,
      providerSystemTags: properties.provider_system_tags,
      excludeProviderSystemTags: properties.exclude_provider_system_tags,
    });
  },

  // The immutable fields are passed through rather than dropped so
  // `updateQuota` can reject a changed value — applying only the mutable ones
  // would leave template and enforced cap divergent, reporting success.
  update: async ({ properties, physicalResourceId }) => {
    await updateQuota({
      id: physicalResourceId,
      // `limit` keeps its `?? undefined` because `toNullableNumber` can return
      // null; `toOptionalString` never does, so the string fields need no
      // fallback (adding one would only leave an unreachable branch behind).
      limit: toNullableNumber(properties.limit) ?? undefined,
      mode: toOptionalString(properties.mode),
      onUnpriced: toOptionalString(properties.on_unpriced),
      scope: toOptionalString(properties.scope),
      metric: toOptionalString(properties.metric),
      window: toOptionalString(properties.window),
      meterType: toOptionalString(properties.meter_type),
      unit: toOptionalString(properties.unit),
      perKey: properties.per_key,
      countSearches: properties.count_searches,
      providerSystemTags: properties.provider_system_tags,
      excludeProviderSystemTags: properties.exclude_provider_system_tags,
      // Distinguish "omitted" from an explicit null: only a declared value is
      // asserted against the stored ref, so a template that leaves the nullable
      // `scope_ref` out is not treated as clearing it.
      scopeRef:
        properties.scope_ref === undefined
          ? undefined
          : toNullableString(properties.scope_ref),
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteQuota({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getQuota({ id: physicalResourceId });
  },
});
