import { DomainError } from '../../errors';
import {
  deleteLedgerAccount,
  findAccountRow,
  getLedgerAccount,
  putLedgerAccount,
} from '../ledgerAccounts';
import { LEDGER_MAX_SCALE, parseLedgerDecimal } from '../ledgerAmounts';
import { ledgers } from '../ledgers';
import { toOptionalString } from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

/**
 * An account's physical id is `<ledger_id>/<key>`: an account has no public id
 * of its own, and a key never holds `/`.
 */
const physicalIdOf = (args: { ledgerId: string; key: string }) => {
  return `${args.ledgerId}/${args.key}`;
};

const PHYSICAL_ID = /^([^/]+)\/(.+)$/;

const readPhysicalId = (physicalId: string) => {
  const [, ledgerId = '', key = ''] = PHYSICAL_ID.exec(physicalId) ?? [];
  return { ledgerId, key };
};

const writtenScale = (value: unknown): number => {
  const decimals = typeof value === 'string' ? /\.(\d*)$/.exec(value) : null;
  return Math.min(decimals?.[1].length ?? 0, LEDGER_MAX_SCALE);
};

const findLedger = async (ledgerId: string) => {
  try {
    return await ledgers.getByPublicId({ id: ledgerId });
  } catch {
    return null;
  }
};

/** A changed `ledger_id` or `key` names another account, never a move. */
const assertSameAccount = (args: {
  physicalResourceId: string;
  properties: Record<string, unknown>;
}) => {
  const stored = readPhysicalId(args.physicalResourceId);
  const declared = {
    ledgerId: args.properties.ledger_id ?? stored.ledgerId,
    key: args.properties.key ?? stored.key,
  };
  if (declared.ledgerId !== stored.ledgerId || declared.key !== stored.key) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `ledger_id and key are immutable: the account is '${args.physicalResourceId}'.`
    );
  }
  return stored;
};

export const ledgerAccountsFormationModule = defineFormationModule({
  resourceType: 'ledger_account',
  authorization: {
    srnResourceType: 'ledger_account',
    parent: {
      type: 'ledger',
      declared: (properties) => {
        return toOptionalString(properties.ledger_id);
      },
      stored: async (physicalResourceId) => {
        const { ledgerId } = readPhysicalId(physicalResourceId);
        return (await findLedger(ledgerId)) ? ledgerId : null;
      },
      childId: {
        declared: (properties) => {
          return toOptionalString(properties.key);
        },
        stored: (physicalResourceId) => {
          return readPhysicalId(physicalResourceId).key;
        },
      },
    },
    create: 'ledgers:PutLedgerAccount',
    update: 'ledgers:PutLedgerAccount',
    delete: 'ledgers:PutLedgerAccount',
  },
  propertiesLabel: 'Ledger account',

  // The ledger's scale is known only at deploy, which checks the decimals
  // against it; here the value is read at the scale it is written in.
  extraChecks: (args) => {
    const value = args.properties.min_balance;
    if (value === undefined || value === null) return;
    pushWriteCheckErrors({
      ...args,
      fields: ['min_balance'],
      check: () => {
        parseLedgerDecimal({
          value,
          scale: writtenScale(value),
          field: 'min_balance',
        });
      },
    });
  },

  create: async ({ properties }) => {
    const ledgerId = properties.ledger_id as string;
    const key = properties.key as string;
    const ledger = await ledgers.getByPublicId({ id: ledgerId });
    if (await findAccountRow({ ledger, key })) {
      throw new DomainError(
        'NAME_CONFLICT',
        `Account '${key}' already exists in ledger '${ledgerId}'.`,
        { name: key }
      );
    }
    await putLedgerAccount({
      ledger,
      key,
      minBalance: properties.min_balance,
      status: properties.status,
      metadata: properties.metadata,
    });
    return { id: physicalIdOf({ ledgerId, key }) };
  },

  update: async ({ properties, physicalResourceId }) => {
    const { ledgerId, key } = assertSameAccount({
      physicalResourceId,
      properties,
    });
    await putLedgerAccount({
      ledger: await ledgers.getByPublicId({ id: ledgerId }),
      key,
      minBalance: properties.min_balance,
      status: properties.status ?? 'active',
      metadata: properties.metadata ?? null,
    });
  },

  // Tolerant of a ledger already gone: its accounts went with it.
  remove: async ({ physicalResourceId }) => {
    const { ledgerId, key } = readPhysicalId(physicalResourceId);
    const ledger = await findLedger(ledgerId);
    if (!ledger) return;
    await deleteLedgerAccount({ ledger, key });
  },

  fetch: async ({ physicalResourceId }) => {
    const { ledgerId, key } = readPhysicalId(physicalResourceId);
    const ledger = await findLedger(ledgerId);
    return ledger ? getLedgerAccount({ ledger, key }) : null;
  },
});
