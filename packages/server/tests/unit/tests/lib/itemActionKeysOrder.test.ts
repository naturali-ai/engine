import { assertActionsHeld } from 'src/lib/writerRule';
import type { IsAllowedFn } from 'src/middleware/authProjectResolvers';
import { authorizeResource } from 'src/rest/v1/resourceAccess';

/**
 * A context a check is handed never replaces a key the item's own name gives:
 * a carried action and a route are evaluated on the account they name.
 */

const PROJECT = 'proj_item_keys';

const capturingIsAllowed = () => {
  const contexts: (Record<string, string> | undefined)[] = [];
  const isAllowed: IsAllowedFn = Object.assign(
    async (args: Parameters<IsAllowedFn>[0]) => {
      contexts.push(args.context);
      return true;
    },
    {
      refusedBy: () => {
        return { principal: { type: 'user' as const, id: null }, denial: null };
      },
    }
  );
  return { isAllowed, contexts };
};

describe("a supplied context naming the item's key", () => {
  test('a carried action is evaluated with the key its name gives', async () => {
    const { isAllowed, contexts } = capturingIsAllowed();

    await assertActionsHeld({
      isAllowed,
      projectPublicId: PROJECT,
      actions: [
        {
          action: 'ledgers:CreateLedgerTransfer',
          resourceType: 'ledger_account',
          parent: { type: 'ledger', id: 'ldg_1' },
          resourceId: 'treasury',
          context: { 'ledgers:AccountKey': 'sales' },
        },
      ],
    });

    expect(contexts).toEqual([{ 'ledgers:AccountKey': 'treasury' }]);
  });

  test('a route is evaluated with the key its name gives', async () => {
    const { isAllowed, contexts } = capturingIsAllowed();

    await authorizeResource({
      ctx: { authUser: { isAllowed } } as never,
      scope: {
        projectId: 1,
        projectPublicId: PROJECT,
        tags: null,
        systemTags: null,
      },
      resourceType: 'ledger_account',
      parent: { type: 'ledger', id: 'ldg_1' },
      resourceId: 'treasury',
      shownBy: [],
      action: 'ledgers:GetLedgerAccount',
      onDenied: 'refuse',
      label: 'Ledger account',
      actionContext: { 'ledgers:AccountKey': 'sales' },
    });

    expect(contexts).toEqual([
      expect.objectContaining({ 'ledgers:AccountKey': 'treasury' }),
    ]);
  });
});
