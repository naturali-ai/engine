import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Ledger } from './Ledger';

/**
 * An account of a ledger, addressed by its caller-chosen `key`. Amounts are
 * minor units; BIGINT reads back as a string.
 */
@Table({
  tableName: 'ledger_accounts',
  indexes: [
    {
      name: 'ledger_accounts_ledger_id_key_unique',
      unique: true,
      fields: ['ledger_id', 'key'],
    },
  ],
})
export class LedgerAccount extends Model {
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

  @Column({ type: DataType.STRING(256), allowNull: false })
  declare key: string;

  /**
   * The balance counter, kept only while `minBalance` is set: an account
   * with no floor is summed from its entries on read.
   */
  @Column({ type: DataType.BIGINT, allowNull: false, defaultValue: 0 })
  declare balance: string;

  /** The floor a debit may not cross; `null` is unbounded. */
  @Column({ type: DataType.BIGINT, allowNull: true })
  declare minBalance: string | null;

  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'active',
  })
  declare status: string;

  @Column({ type: DataType.JSONB, allowNull: true })
  declare metadata: Record<string, unknown> | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare balanceUpdatedAt: Date | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
