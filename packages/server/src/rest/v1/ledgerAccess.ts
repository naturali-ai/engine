import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import { readAccountKey } from 'src/lib/ledgerAccounts';
import { type LedgerRow, ledgers } from 'src/lib/ledgers';
import { readsShowing } from 'src/lib/permissionCatalog';
import { isSrnId } from 'src/lib/srn';

import { authorizeResource, type ResourceAccess } from './resourceAccess';

/** The action key every account check carries: the account's key. */
const ACCOUNT_KEY = 'ledgers:AccountKey';

/**
 * What a ledger route checks its action on: the ledger, one of its accounts
 * (by key, with `ledgers:AccountKey`, so a policy can bind it to
 * `actor:${iam:ActorId}`), or one of its transfers. A collection is checked
 * with no `id`.
 */
export type LedgerTarget =
  | { type: 'ledger' }
  | { type: 'ledger_account'; key?: string }
  | { type: 'ledger_transfer'; id?: string };

const targetOf = (args: {
  target: LedgerTarget;
  ledgerId: string;
}): {
  resourceType: string;
  parent?: { type: string; id: string };
  resourceId?: string;
  actionContext?: Record<string, string>;
} => {
  const { target, ledgerId } = args;
  if (target.type === 'ledger') {
    return { resourceType: target.type, resourceId: ledgerId };
  }
  const parent = { type: 'ledger', id: ledgerId };
  if (target.type === 'ledger_account') {
    if (target.key === undefined) return { resourceType: target.type, parent };
    const key = readAccountKey(target.key);
    return {
      resourceType: target.type,
      parent,
      resourceId: key,
      actionContext: { [ACCOUNT_KEY]: key },
    };
  }
  if (target.id !== undefined && !isSrnId(target.id)) {
    throw notFound({ noun: 'Transfer', id: target.id });
  }
  return { resourceType: target.type, parent, resourceId: target.id };
};

/**
 * Authorizes `action` on each of `targets` in the ledger the route names,
 * then loads it. A read hides a refusal as `404`; a write says it.
 */
export const requireLedger = async (args: {
  ctx: Context;
  action: string;
  access: 'read' | 'write';
  targets: LedgerTarget[];
}): Promise<ResourceAccess & { ledger: LedgerRow }> => {
  const ledgerId: string = args.ctx.params.ledger_id;
  const scope = await ledgers.findScope({ id: ledgerId });
  let access: ResourceAccess | null = null;
  for (const target of args.targets) {
    access = await authorizeResource({
      ctx: args.ctx,
      scope,
      ...targetOf({ target, ledgerId }),
      missingId: ledgerId,
      label: 'Ledger',
      shownBy: readsShowing({ module: 'ledgers', noun: 'Ledger' }),
      action: args.action,
      onDenied: args.access === 'read' ? 'hide' : 'refuse',
    });
  }
  if (!access) throw notFound({ noun: 'Ledger', id: ledgerId });
  const ledger = await ledgers.getByPublicId({
    id: ledgerId,
    projectIds: access.projectIds,
  });
  return { ...access, ledger };
};
