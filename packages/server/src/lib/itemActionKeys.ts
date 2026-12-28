/**
 * The action keys a check on one item of a type carries whatever asks it (a
 * route, a built-in formation resource, a carried action), so a policy
 * conditioned on one reads the same at each (`tests/harness/itemActionKeys.test.mjs`).
 */
const ITEM_ACTION_KEYS: ReadonlyMap<
  string,
  (id: string) => Record<string, string>
> = new Map([
  [
    'ledger_account',
    (key: string) => {
      return { 'ledgers:AccountKey': key };
    },
  ],
]);

/** What a check on `resourceId` carries; nothing for a collection. */
const itemActionKeys = (args: {
  resourceType: string;
  resourceId?: string;
}): Record<string, string> => {
  if (args.resourceId === undefined) return {};
  return ITEM_ACTION_KEYS.get(args.resourceType)?.(args.resourceId) ?? {};
};

/**
 * The context a check on one item evaluates with: the one a caller, a carried
 * action or the route supplies, under the keys the item's own name gives, so
 * no supplied key replaces them.
 */
export const itemCheckContext = (args: {
  resourceType: string;
  resourceId?: string;
  context: Record<string, string> | undefined;
}): Record<string, string> => {
  return { ...args.context, ...itemActionKeys(args) };
};
