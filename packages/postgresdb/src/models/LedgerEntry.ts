import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Ledger } from './Ledger';
import { LedgerAccount } from './LedgerAccount';
import { LedgerTransfer } from './LedgerTransfer';

/**
 * A transfer's effect on one account. `metadata` is the transfer's, copied
 * because neither ever changes, so entries filter and group by it alone.
 */
@Table({
  tableName: 'ledger_entries',
  updatedAt: false,
  indexes: [
    {
      name: 'ledger_entries_account_id_id_idx',
      fields: ['account_id', 'id'],
    },
    {
      name: 'ledger_entries_account_id_created_at_idx',
      fields: ['account_id', 'created_at'],
    },
    {
      name: 'ledger_entries_transfer_id_idx',
      fields: ['transfer_id'],
    },
    {
      name: 'ledger_entries_metadata_gin_idx',
      using: 'gin',
      fields: [{ name: 'metadata', operator: 'jsonb_path_ops' }],
    },
  ],
})
export class LedgerEntry extends Model {
  @ForeignKey(() => {
    return Ledger;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare ledgerId: number;

  @BelongsTo(
    () => {
      return Ledger;
    },
    { onDelete: 'CASCADE' }
  )
  declare ledger: Ledger;

  @ForeignKey(() => {
    return LedgerAccount;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare accountId: number;

  @BelongsTo(
    () => {
      return LedgerAccount;
    },
    { onDelete: 'CASCADE' }
  )
  declare account: LedgerAccount;

  @ForeignKey(() => {
    return LedgerTransfer;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare transferId: number;

  @BelongsTo(
    () => {
      return LedgerTransfer;
    },
    { onDelete: 'CASCADE' }
  )
  declare transfer: LedgerTransfer;

  /** `debit` leaves the account, `credit` enters it. */
  @Column({ type: DataType.STRING(8), allowNull: false })
  declare direction: string;

  /** Minor units, always positive. BIGINT reads back as a string. */
  @Column({ type: DataType.BIGINT, allowNull: false })
  declare amount: string;

  /**
   * The counter after this entry, for an account with a floor; `null` for an
   * unbounded one, whose running balance is summed on read.
   */
  @Column({ type: DataType.BIGINT, allowNull: true })
  declare balanceAfter: string | null;

  /** The other account's key. */
  @Column({ type: DataType.STRING(256), allowNull: false })
  declare counterparty: string;

  @Column({ type: DataType.STRING(255), allowNull: true })
  declare externalRef: string | null;

  @Column({ type: DataType.JSONB, allowNull: true })
  declare metadata: Record<string, unknown> | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;
}
