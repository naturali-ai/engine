import { transferAllowingBelowMin } from 'src/lib/ledgerInternal';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { LEDGER_ACTIONS, ledgerClient } from '../../fixtures/ledgers';

/**
 * A debit below the source's floor, which no route or tool reaches
 * (`tests/harness/ledgerBoundary.test.mjs`): only server code calls it.
 */
describe('transferAllowingBelowMin', () => {
  let client: ReturnType<typeof ledgerClient>;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'ledgerinternal',
      policyActions: LEDGER_ACTIONS,
    });
    client = ledgerClient({
      token: setup.userToken,
      projectId: setup.projectId,
    });
  }, 60_000);

  test('debits past the floor', async () => {
    const ledger = await client.fundedLedger('1.00');
    const { transfer, created } = await transferAllowingBelowMin({
      ledgerId: ledger.id,
      from: 'wallet',
      to: 'source',
      amount: 350n,
      externalRef: 'charge-1',
    });
    expect(created).toBe(true);
    expect(transfer).toMatchObject({ from: 'wallet', amount: '3.50' });
    const wallet = await client.getAccount(ledger.id, 'wallet');
    expect(wallet.body.balance).toBe('-2.50');
  });

  test('a frozen source is still refused', async () => {
    const ledger = await client.fundedLedger('1.00');
    await client.putAccount(ledger.id, 'wallet', { status: 'frozen' });
    await expect(
      transferAllowingBelowMin({
        ledgerId: ledger.id,
        from: 'wallet',
        to: 'source',
        amount: 100n,
      })
    ).rejects.toMatchObject({ code: 'LEDGER_ACCOUNT_FROZEN' });
  });
});
