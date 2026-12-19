import { authenticatedTestClient } from '../testClient';

/** Every ledger action, for a caller a test does not narrow. */
export const LEDGER_ACTIONS = [
  'ledgers:ListLedgers',
  'ledgers:CreateLedger',
  'ledgers:GetLedger',
  'ledgers:UpdateLedger',
  'ledgers:DeleteLedger',
  'ledgers:ListLedgerAccounts',
  'ledgers:PutLedgerAccount',
  'ledgers:GetLedgerAccount',
  'ledgers:GetLedgerAccountEntries',
  'ledgers:GetLedgerAccountStatement',
  'ledgers:CreateLedgerTransfer',
  'ledgers:ListLedgerTransfers',
  'ledgers:GetLedgerTransfer',
  'ledgers:ReverseLedgerTransfer',
  'ledgers:OverdrawLedgerAccount',
];

let seq = 0;

/** A ledger client over one caller's token. */
export const ledgerClient = (args: { token: string; projectId: string }) => {
  const api = () => {
    return authenticatedTestClient(args.token);
  };

  const createLedger = async (body: Record<string, unknown> = {}) => {
    seq += 1;
    const res = await api()
      .post('/api/v1/ledgers')
      .send({
        project_id: args.projectId,
        name: `ledger-${seq}-${Date.now()}`,
        unit: 'BRL',
        scale: 2,
        ...body,
      });
    expect(res.status).toBe(201);
    return res.body as { id: string; scale: number };
  };

  const putAccount = (
    ledgerId: string,
    key: string,
    body: Record<string, unknown> = {}
  ) => {
    return api().put(`/api/v1/ledgers/${ledgerId}/accounts/${key}`).send(body);
  };

  const account = async (
    ledgerId: string,
    key: string,
    body: Record<string, unknown> = {}
  ) => {
    const res = await putAccount(ledgerId, key, body);
    expect(res.status).toBe(201);
    return res.body;
  };

  const transfer = (ledgerId: string, body: Record<string, unknown>) => {
    return api().post(`/api/v1/ledgers/${ledgerId}/transfers`).send(body);
  };

  const getAccount = (ledgerId: string, key: string) => {
    return api().get(`/api/v1/ledgers/${ledgerId}/accounts/${key}`);
  };

  /** A ledger with `source` (unbounded) and `wallet` (floor 0) holding `funds`. */
  const fundedLedger = async (funds = '100.00') => {
    const ledger = await createLedger();
    await account(ledger.id, 'source', { min_balance: null });
    await account(ledger.id, 'wallet');
    const res = await transfer(ledger.id, {
      from: 'source',
      to: 'wallet',
      amount: funds,
    });
    expect(res.status).toBe(201);
    return ledger;
  };

  return {
    api,
    createLedger,
    putAccount,
    account,
    transfer,
    getAccount,
    fundedLedger,
  };
};
