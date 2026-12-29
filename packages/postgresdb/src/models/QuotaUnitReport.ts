import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Project } from './Project';

/**
 * Units of a project's own events it reported (`POST /quotas/units`), one row
 * per idempotency key: what a `units` quota sums over its window. Internal
 * table: a report is answered by its key, so it has no `publicId`.
 */
@Table({
  tableName: 'quota_unit_reports',
  timestamps: true,
  updatedAt: false,
  indexes: [
    {
      name: 'quota_unit_reports_project_id_idempotency_key_unique',
      unique: true,
      fields: ['project_id', 'idempotency_key'],
    },
    // The window read of every quota on the unit.
    {
      name: 'quota_unit_reports_project_id_unit_created_at_idx',
      fields: ['project_id', 'unit', 'created_at'],
    },
  ],
})
export class QuotaUnitReport extends Model {
  /** Rows only accumulate. BIGINT reads back as a string. */
  @Column({ type: DataType.BIGINT, primaryKey: true, autoIncrement: true })
  declare id: string;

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

  @Column({ type: DataType.STRING(64), allowNull: false })
  declare unit: string;

  @Column({ type: DataType.INTEGER, allowNull: false })
  declare quantity: number;

  /** By public id alone, like the group: the count outlives who it names. */
  @Column({ type: DataType.STRING(32), allowNull: true })
  declare actorPublicId: string | null;

  @Column({ type: DataType.STRING(32), allowNull: true })
  declare actorGroupPublicId: string | null;

  @Column({ type: DataType.STRING(255), allowNull: false })
  declare idempotencyKey: string;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;
}
