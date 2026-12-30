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
 * Units of a project's own events it reported (`POST /quotas/units`), one
 * unreleased row per idempotency key: what a `units` quota sums over its
 * window, or, for `current`, the unreleased ones. Internal table: a report is
 * answered by its key, so it has no `publicId`.
 */
@Table({
  tableName: 'quota_unit_reports',
  timestamps: true,
  updatedAt: false,
  indexes: [
    {
      name: 'quota_unit_reports_project_id_held_idempotency_key_unique',
      unique: true,
      fields: ['project_id', 'idempotency_key'],
      where: { released_at: null },
    },
    // The window read of every quota on the unit.
    {
      name: 'quota_unit_reports_project_id_unit_created_at_idx',
      fields: ['project_id', 'unit', 'created_at'],
    },
    // What an actor, a group or the project holds now.
    {
      name: 'quota_unit_reports_project_id_unit_held_actor_public_id_idx',
      fields: ['project_id', 'unit', 'actor_public_id'],
      where: { released_at: null },
    },
    {
      name: 'quota_unit_reports_project_id_unit_held_actor_group_id_idx',
      fields: ['project_id', 'unit', 'actor_group_public_id'],
      where: { released_at: null },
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

  /** Null while the unit is held. Released, it frees its key. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare releasedAt: Date | null;
}
