import { DomainError } from '../errors';
import {
  requestTagKey,
  RESOURCE_TYPE_KEY,
  resourceTagKey,
} from './iamConditionKeys';
import { isStringRecord, readStringBag } from './stringBag';
import { applyFilterWhere, containment } from './structuredFilter';

export { isStringRecord };

/**
 * The attribute every tagged model spells its bag as, so one containment
 * fragment serves a listing, a joined chunk scan and a memory selection alike.
 */
const TAGS_ATTRIBUTE = 'tags';

/** The attribute of the platform's bag beside it, read the same way. */
const SYSTEM_TAGS_ATTRIBUTE = 'systemTags';

/**
 * A bag only the platform writes: a row's provenance (`conversation`,
 * `actor`, `agent`, `role`). No request body declares it, so a tenant write
 * naming `system_tags` is refused by `strictFields`; `iam:SystemTag/<key>`
 * conditions and knowledge search's `system_tags` filter read it.
 */
export type SystemTags = Record<string, string>;

/**
 * What a tag bag may hold.
 *
 * Every pair reaches the IAM evaluation context of every `isAllowed` call on
 * the resource, and every `iam:ResourceTag/<key>` condition compiled into a
 * listing, so the bag is a cost on the request path rather than a column that
 * merely grows. Bounding it where it is written is what keeps that cost
 * knowable; bounding it on a read would be too late for the write that already
 * landed.
 */
export const TAG_BAG_LIMITS = {
  keys: 50,
  keyLength: 128,
  valueLength: 256,
} as const;

const refuseTagLimit = (args: { message: string; limit: number }): never => {
  throw new DomainError('VALIDATION_FAILED', args.message, {
    limit: args.limit,
  });
};

/**
 * Holds a bag to {@link TAG_BAG_LIMITS}, returning it unchanged. Both the bag a
 * caller sends and the bag a merge produces go through here, because a bounded
 * incoming bag merged onto a full one is still an unbounded stored bag.
 */
export const assertTagBagLimits = <
  T extends Record<string, string> | null | undefined,
>(
  tags: T
): T => {
  const callerKeys = Object.keys(tags ?? {});

  if (callerKeys.length > TAG_BAG_LIMITS.keys) {
    refuseTagLimit({
      message: `a tag bag holds at most ${TAG_BAG_LIMITS.keys} keys; this one has ${callerKeys.length}`,
      limit: TAG_BAG_LIMITS.keys,
    });
  }

  for (const key of callerKeys) {
    if (key.length > TAG_BAG_LIMITS.keyLength) {
      refuseTagLimit({
        message: `a tag key is at most ${TAG_BAG_LIMITS.keyLength} characters: '${key.slice(0, 32)}…' is ${key.length}`,
        limit: TAG_BAG_LIMITS.keyLength,
      });
    }
    const value = tags?.[key] ?? '';
    if (value.length > TAG_BAG_LIMITS.valueLength) {
      refuseTagLimit({
        message: `a tag value is at most ${TAG_BAG_LIMITS.valueLength} characters: '${key}' holds ${value.length}`,
        limit: TAG_BAG_LIMITS.valueLength,
      });
    }
  }

  return tags;
};

/**
 * Resolves the new tag bag for a tag write: a shallow merge over the current
 * tags when `merge` is set, a full replacement otherwise.
 *
 * One expression for the five modules that write tags (actors, conversations,
 * documents, files, sessions).
 *
 * Both bags are treated as **opaque values** — the helper spreads them without
 * reading a single key, which is what `.claude/rules/case-convention.md`
 * prescribes for `tags` and why a `cost_center`/`costCenter` collapse cannot
 * happen here.
 */
export const mergeTags = (args: {
  current: Record<string, string> | null | undefined;
  incoming: Record<string, string>;
  merge?: boolean;
}): Record<string, string> => {
  return assertTagBagLimits(
    args.merge ? { ...(args.current ?? {}), ...args.incoming } : args.incoming
  );
};

/**
 * Whether a tag bag is actually a filter. An empty object narrows nothing —
 * JSONB containment against `{}` matches every row — so it must never reach a
 * query as though it did.
 */
export const hasTagFilter = (
  tags: Record<string, string> | undefined
): tags is Record<string, string> => {
  return tags !== undefined && Object.keys(tags).length > 0;
};

/**
 * Parses `key:value` query-string pairs into a tag bag, the query-string
 * spelling of the same object a JSON body carries. Splits on the FIRST colon
 * only, so a value may itself contain colons. Returns null for a malformed
 * pair, which the caller reports as a client error rather than silently
 * dropping a filter the caller believed narrowed the result.
 */
export const parseTagPairs = (
  raw: string | string[] | undefined
): Record<string, string> | null | undefined => {
  if (raw === undefined) return undefined;
  const values = Array.isArray(raw) ? raw : [raw];
  const tags: Record<string, string> = {};
  for (const pair of values) {
    const separator = pair.indexOf(':');
    if (separator <= 0) return null;
    tags[pair.slice(0, separator)] = pair.slice(separator + 1);
  }
  return tags;
};

/**
 * IAM evaluation context for the tags a request writes: one
 * `iam:RequestTag/<key>` entry per pair, keys and values verbatim.
 */
export const buildRequestTagContext = (
  tags: Record<string, string>
): Record<string, string> => {
  return Object.fromEntries(
    Object.entries(tags).map(([key, value]) => {
      return [requestTagKey(key), value];
    })
  );
};

/**
 * IAM evaluation context for a tagged resource: `iam:ResourceType` plus one
 * `iam:ResourceTag/<key>` entry per tag, keys and values verbatim, so a policy
 * condition reads exactly the pairs `?tags=` and knowledge search filter on.
 */
const buildResourceTagContext = (args: {
  resourceType: string;
  tags: Record<string, string> | null | undefined;
}): Record<string, string> => {
  const context: Record<string, string> = {
    [RESOURCE_TYPE_KEY]: args.resourceType,
  };
  for (const [key, value] of Object.entries(args.tags ?? {})) {
    context[resourceTagKey(key)] = value;
  }
  return context;
};

/**
 * What every `isAllowed` call on a tagged resource passes: its type and tags
 * as context, and its system tags as the chain's bag, the only place an
 * `iam:SystemTag/<key>` condition reads (a check's context never carries one).
 * `systemTags` is required so a new call site states it.
 */
export const resourceTagCheck = (args: {
  resourceType: string;
  tags: Record<string, string> | null | undefined;
  systemTags: SystemTags | null | undefined;
  /**
   * A tagged parent's bags: each node of the chain is then decided on its own
   * bags, as a listing decides its rows and their parent's.
   */
  parent?: {
    tags: Record<string, string> | null | undefined;
    systemTags: SystemTags | null | undefined;
  };
}): {
  context: Record<string, string>;
  tagBags?: Record<string, string>[];
  systemTagBags: SystemTags[];
} => {
  if (args.parent) {
    return {
      context: { [RESOURCE_TYPE_KEY]: args.resourceType },
      tagBags: [args.parent.tags ?? {}, args.tags ?? {}],
      systemTagBags: [args.parent.systemTags ?? {}, args.systemTags ?? {}],
    };
  }
  return {
    context: buildResourceTagContext(args),
    systemTagBags: [args.systemTags ?? {}],
  };
};

/** A row's two bags as the wire names them; an unset bag reads `{}`. */
export const tagBagsOf = (row: {
  tags: Record<string, string> | null;
  systemTags: SystemTags | null;
}) => {
  return { tags: row.tags ?? {}, system_tags: row.systemTags ?? {} };
};

/**
 * Reads a `tags` value from a request body: a flat bag of string values
 * (`readStringBag`) within the tag bounds.
 */
export const readTagBag = (
  value: unknown
): Record<string, string> | undefined => {
  if (value === undefined) return undefined;
  return assertTagBagLimits(readStringBag({ field: 'tags', value }));
};

/**
 * Reads a `system_tags` search filter: a flat bag of string values, under the
 * same bounds as a tag bag. A filter, never a write.
 */
export const readSystemTagFilter = (value: unknown): SystemTags | undefined => {
  if (value === undefined) return undefined;
  return assertTagBagLimits(readStringBag({ field: 'system_tags', value }));
};

/** `readTagBag` for update bodies where `null` means "clear the bag". */
export const readNullableTagBag = (
  value: unknown
): Record<string, string> | null | undefined => {
  if (value === null) return null;
  return readTagBag(value);
};

const readPairsQuery = (args: {
  name: 'tags' | 'system_tags';
  raw: string | string[] | undefined;
}): Record<string, string> | undefined => {
  const pairs = parseTagPairs(args.raw);
  if (pairs === null) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${args.name} must be \`key:value\` pairs, e.g. ${args.name}=team:finance`
    );
  }
  return pairs;
};

/**
 * Reads the `?tags=key:value` list filter from a query string: the same bag a
 * JSON body carries, spelled as repeatable `key:value` pairs. A pair without a
 * colon is rejected rather than dropped, which would widen the result set the
 * caller believed it had narrowed.
 */
export const readTagQuery = (
  raw: string | string[] | undefined
): Record<string, string> | undefined => {
  return readPairsQuery({ name: 'tags', raw });
};

/** {@link readTagQuery} for `?system_tags=`, on the platform's bag. */
export const readSystemTagQuery = (
  raw: string | string[] | undefined
): SystemTags | undefined => {
  return readPairsQuery({ name: 'system_tags', raw });
};

/**
 * The where-fragment that matches a tag bag: every requested pair present with
 * exactly that value.
 *
 * The one matching rule shared by `?tags=`, knowledge search and the
 * `iam:ResourceTag/<key>` fragments `policyCompiler` emits, and the same
 * containment a `metadata` equality compiles to — `?tags=key:value` is the
 * query-string spelling of that equality on the other bag, so both go through
 * `containment` rather than each spelling `@>` for itself.
 */
export const tagContainment = (tags: Record<string, string>) => {
  return containment({ attribute: TAGS_ATTRIBUTE, bag: tags });
};

/** {@link tagContainment} on the platform's bag. */
export const systemTagContainment = (systemTags: SystemTags) => {
  return containment({ attribute: SYSTEM_TAGS_ATTRIBUTE, bag: systemTags });
};

/** {@link applyTagFilter} on the platform's bag. */
export const applySystemTagFilter = (args: {
  where: Record<string, unknown>;
  systemTags: SystemTags | undefined;
}): void => {
  if (!hasTagFilter(args.systemTags)) return;
  applyFilterWhere({
    where: args.where,
    fragments: [systemTagContainment(args.systemTags)],
  });
};

/**
 * Narrows a list query by tags. A missing or empty bag leaves `where` alone:
 * containment against `{}` matches every row, so it must never reach a query
 * as though it were a filter.
 *
 * ANDed beside what the caller already has rather than assigned onto the bag's
 * attribute: a compiled IAM policy carries its own containment on the same
 * column, and a filter is a question about rows the caller may already see.
 */
export const applyTagFilter = (args: {
  where: Record<string, unknown>;
  tags: Record<string, string> | undefined;
}): void => {
  if (!hasTagFilter(args.tags)) return;
  applyFilterWhere({
    where: args.where,
    fragments: [tagContainment(args.tags)],
  });
};
