import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Ledger } from './Ledger';
import { LedgerAccount } from './LedgerAccount';

/**
 * An amount moved from one account to another. Never updated or deleted: a
 * reversal is a second transfer naming this one.
 */
@Table({
  tableName: 'ledger_transfers',
  hooks: {
    beforeValidate: (instance: LedgerTransfer) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.ledgerTransfer);
      }
    },
  },
  indexes: [
    {
      name: 'ledger_transfers_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'ledger_transfers_ledger_id_external_ref_unique',
      unique: true,
      fields: ['ledger_id', 'external_ref'],
    },
    {
      name: 'ledger_transfers_ledger_id_idempotency_unique',
      unique: true,
      fields: ['ledger_id', 'idempotency_key', 'idempotency_position'],
    },
    {
      name: 'ledger_transfers_reverses_transfer_id_unique',
      unique: true,
      fields: ['reverses_transfer_id'],
    },
    {
      name: 'ledger_transfers_ledger_id_created_at_idx',
      fields: ['ledger_id', 'created_at'],
    },
  ],
})
export class LedgerTransfer extends Model {
  @Column({ type: DataType.STRING(32), allowNull: false })
  declare publicId: string;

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
  declare fromAccountId: number;

  @BelongsTo(
    () => {
      return LedgerAccount;
    },
    { foreignKey: 'fromAccountId', as: 'fromAccount', onDelete: 'CASCADE' }
  )
  declare fromAccount: LedgerAccount;

  @ForeignKey(() => {
    return LedgerAccount;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare toAccountId: number;

  @BelongsTo(
    () => {
      return LedgerAccount;
    },
    { foreignKey: 'toAccountId', as: 'toAccount', onDelete: 'CASCADE' }
  )
  declare toAccount: LedgerAccount;

  /** Minor units, always positive. BIGINT reads back as a string. */
  @Column({ type: DataType.BIGINT, allowNull: false })
  declare amount: string;

  @Column({ type: DataType.STRING(255), allowNull: true })
  declare externalRef: string | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare description: string | null;

  @Column({ type: DataType.JSON, allowNull: true })
  declare metadata: Record<string, unknown> | null;

  /**
   * The request asked to cross the source's `min_balance`; a server charge
   * crosses it without asking and stores `false`.
   */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: false })
  declare allowBelowMinBalance: boolean;

  @ForeignKey(() => {
    return LedgerTransfer;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare reversesTransferId: number | null;

  @BelongsTo(
    () => {
      return LedgerTransfer;
    },
    { foreignKey: 'reversesTransferId', as: 'reverses', onDelete: 'CASCADE' }
  )
  declare reverses: LedgerTransfer | null;

  @Column({ type: DataType.STRING(255), allowNull: true })
  declare idempotencyKey: string | null;

  /** The digest of the whole request that claimed `idempotencyKey`. */
  @Column({ type: DataType.STRING(64), allowNull: true })
  declare idempotencyDigest: string | null;

  /** The transfer's place in the request that claimed the key; 0 for one. */
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare idempotencyPosition: number;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
