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
import { Organization } from './Organization';
import { Project } from './Project';

/**
 * A ledger account that pays an organization's priced usage. `projectId` is
 * the ledger's project, which may differ from every project of the
 * organization it pays for.
 */
@Table({
  tableName: 'spend_bindings',
  hooks: {
    beforeValidate: (instance: SpendBinding) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.spendBinding);
      }
    },
  },
  indexes: [
    {
      name: 'spend_bindings_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'spend_bindings_organization_id_unique',
      unique: true,
      fields: ['organization_id'],
    },
  ],
})
export class SpendBinding extends Model {
  @Column({ type: DataType.STRING(32), allowNull: false })
  declare publicId: string;

  @ForeignKey(() => {
    return Project;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare projectId: number;

  @BelongsTo(
    () => {
      return Project;
    },
    { onDelete: 'CASCADE' }
  )
  declare project: Project;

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
  declare payerKey: string;

  @Column({ type: DataType.STRING(256), allowNull: false })
  declare toKey: string;

  @ForeignKey(() => {
    return Organization;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare organizationId: number;

  @BelongsTo(
    () => {
      return Organization;
    },
    { onDelete: 'CASCADE' }
  )
  declare organization: Organization;

  /** Provider system tag key → the values that mark a provider billed here. */
  @Column({ type: DataType.JSON, allowNull: false, defaultValue: {} })
  declare chargesProviderSystemTags: Record<string, string[]>;

  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: true })
  declare chargesEmbeddings: boolean;

  /** `at_floor` refuses at `balance <= min_balance`, `below_floor` at `<`. */
  @Column({ type: DataType.STRING(16), allowNull: false })
  declare refuseAt: string;

  /** Minor units of the ledger; a charge crossing it fires `balance_low`. */
  @Column({ type: DataType.BIGINT, allowNull: true })
  declare lowBalance: string | null;

  /** Minor units of the ledger the binding may charge in a UTC calendar month. */
  @Column({ type: DataType.BIGINT, allowNull: true })
  declare monthlyLimit: string | null;

  /** `enforce` refuses charged calls past `monthlyLimit`; `monitor` only reports. */
  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'enforce',
  })
  declare monthlyLimitMode: string;

  /** Minor units charged in `monthlyChargedMonth`; another month reads as zero. */
  @Column({ type: DataType.BIGINT, allowNull: false, defaultValue: 0 })
  declare monthlyCharged: string;

  /** The UTC month `monthlyCharged` counts, as `YYYY-MM`. */
  @Column({ type: DataType.STRING(7), allowNull: true })
  declare monthlyChargedMonth: string | null;

  /** The UTC month `spend_bindings.monthly_limit_exceeded` last fired in. */
  @Column({ type: DataType.STRING(7), allowNull: true })
  declare monthlyLimitReportedMonth: string | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare description: string | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
