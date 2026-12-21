/**
 * The providers a `cost_usd` quota counts: one provider (`ai_provider` scope)
 * or those whose system tags a selector admits. Read where the quota is
 * written, where its window is summed and where a model call asks it, so the
 * three never disagree on which spend a cap measures.
 */
import { db } from '../db';
import { providerIsBilled } from './spendBindingCharges';

export type ProviderTagSelector = Record<string, string[]>;

/** What narrows a quota to providers; both null and no `ai_provider` scope count every one. */
export type QuotaProviderTarget = {
  scope: string;
  scopeRef: string | null;
  providerSystemTags: ProviderTagSelector | null;
  excludeProviderSystemTags: ProviderTagSelector | null;
};

/** The scopes a selector may narrow: the ones no single provider or agent already names. */
const SELECTOR_SCOPES = ['project', 'organization'];

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const selectorError = (args: {
  field: string;
  value: unknown;
}): string | null => {
  if (args.value === undefined || args.value === null) return null;
  const shape = `${args.field} must map tag keys to non-empty lists of strings.`;
  if (!isRecord(args.value) || Object.keys(args.value).length === 0) {
    return shape;
  }
  for (const values of Object.values(args.value)) {
    const valid =
      Array.isArray(values) &&
      values.length > 0 &&
      values.every((value) => {
        return typeof value === 'string' && value !== '';
      });
    if (!valid) return shape;
  }
  return null;
};

/** The selector rule at create time: `cost_usd` only, at project or organization scope. */
export const validateProviderSelector = (args: {
  scope: string;
  metric: string;
  providerSystemTags: unknown;
  excludeProviderSystemTags: unknown;
}): string | null => {
  const fields = [
    { field: 'provider_system_tags', value: args.providerSystemTags },
    {
      field: 'exclude_provider_system_tags',
      value: args.excludeProviderSystemTags,
    },
  ];
  for (const entry of fields) {
    const error = selectorError(entry);
    if (error) return error;
    if (entry.value === undefined || entry.value === null) continue;
    if (args.metric !== 'cost_usd') {
      return `${entry.field} only applies to metric "cost_usd".`;
    }
    if (!SELECTOR_SCOPES.includes(args.scope)) {
      return `${entry.field} only applies to scope "project" or "organization".`;
    }
  }
  return null;
};

/** Whether the quota counts only some providers, so a model call must name its own to be matched. */
export const targetsProviders = (quota: QuotaProviderTarget): boolean => {
  return (
    quota.scope === 'ai_provider' ||
    quota.providerSystemTags !== null ||
    quota.excludeProviderSystemTags !== null
  );
};

/** Whether a provider's tags pass the selector: listed in the include, absent from the exclude. */
export const tagsPassSelector = (args: {
  systemTags: Record<string, string>;
  quota: QuotaProviderTarget;
}): boolean => {
  const { quota } = args;
  if (
    quota.providerSystemTags !== null &&
    !providerIsBilled({
      providerSystemTags: args.systemTags,
      charges: quota.providerSystemTags,
    })
  ) {
    return false;
  }
  return !(
    quota.excludeProviderSystemTags !== null &&
    providerIsBilled({
      providerSystemTags: args.systemTags,
      charges: quota.excludeProviderSystemTags,
    })
  );
};

/**
 * The providers among `aiProviderIds` the quota counts. Spend on no provider
 * (an embedding) is counted only by a quota that targets none.
 */
export const countedProviderIds = async (args: {
  quota: QuotaProviderTarget;
  aiProviderIds: Array<number | null>;
}): Promise<Set<number | null>> => {
  const { quota } = args;
  if (!targetsProviders(quota)) return new Set(args.aiProviderIds);
  const ids = args.aiProviderIds.filter((id): id is number => {
    return id !== null;
  });
  if (ids.length === 0) return new Set();
  const providers = await db.AiProvider.findAll({
    where: { id: [...new Set(ids)] },
    attributes: ['id', 'publicId', 'systemTags'],
  });
  const counted = providers.filter((provider) => {
    if (quota.scope === 'ai_provider') {
      return provider.publicId === quota.scopeRef;
    }
    return tagsPassSelector({ systemTags: provider.systemTags ?? {}, quota });
  });
  return new Set(
    counted.map((provider) => {
      return provider.id as number;
    })
  );
};

/** A selector's value, the same whatever order it lists keys and values in. */
export const canonicalSelector = (
  selector: ProviderTagSelector | null | undefined
): string => {
  if (!selector) return '';
  return JSON.stringify(
    Object.keys(selector)
      .sort()
      .map((key) => {
        return [key, [...selector[key]].sort()];
      })
  );
};

/** A validated selector as stored: an absent one is null. */
const selectorOrNull = (value: unknown): ProviderTagSelector | null => {
  return value === undefined || value === null
    ? null
    : (value as ProviderTagSelector);
};

/** Both selectors of a validated write, as stored. */
export const storedSelectors = (args: {
  providerSystemTags?: unknown;
  excludeProviderSystemTags?: unknown;
}) => {
  return {
    providerSystemTags: selectorOrNull(args.providerSystemTags),
    excludeProviderSystemTags: selectorOrNull(args.excludeProviderSystemTags),
  };
};

/** The quota with the same identity, the selector compared by value. */
export const findSameQuota = async (args: {
  where: Record<string, unknown>;
  providerSystemTags: ProviderTagSelector | null;
  excludeProviderSystemTags: ProviderTagSelector | null;
}): Promise<InstanceType<(typeof db)['Quota']> | null> => {
  const candidates = (await db.Quota.findAll({
    where: args.where,
    attributes: ['id', 'providerSystemTags', 'excludeProviderSystemTags'],
  })) as Array<InstanceType<(typeof db)['Quota']>>;
  return (
    candidates.find((quota) => {
      return (
        canonicalSelector(quota.providerSystemTags) ===
          canonicalSelector(args.providerSystemTags) &&
        canonicalSelector(quota.excludeProviderSystemTags) ===
          canonicalSelector(args.excludeProviderSystemTags)
      );
    }) ?? null
  );
};
