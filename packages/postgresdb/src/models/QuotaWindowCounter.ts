import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Quota } from './Quota';

/**
 * Per-window fixed counters: a `requests` quota's request count, and an
 * organization `runs` quota's runs carried from projects deleted in the
 * window. One row per `(quotaId, windowKey)` — the composite primary key is
 * the atomic upsert/increment target. Internal table: never exposed through
 * the API, no `publicId`. Token/cost windows have no counter table (they
 * aggregate `UsageMeter` at check time).
 */
@Table({
  tableName: 'quota_window_counters',
  timestamps: false,
})
export class QuotaWindowCounter extends Model {
  @ForeignKey(() => {
    return Quota;
  })
  @Column({ type: DataType.INTEGER, allowNull: false, primaryKey: true })
  declare quotaId: number;

  @BelongsTo(() => {
    return Quota;
  })
  declare quota: Quota;

  /**
   * Truncated timestamp (`2026-07-07T12:31Z`) or `YYYY-MM`, after `<project id>:`
   * on an organization's `requests` quota, which counts each project apart.
   */
  @Column({ type: DataType.STRING, allowNull: false, primaryKey: true })
  declare windowKey: string;

  @Column({ type: DataType.BIGINT, allowNull: false, defaultValue: 0 })
  declare count: number;

  /**
   * When this count's breach was announced, on a quota counting each project
   * apart; any other keeps its fired window on the quota.
   */
  @Column({ type: DataType.DATE, allowNull: true })
  declare firedAt: Date | null;

  @Column({ type: DataType.DATE, allowNull: false })
  declare updatedAt: Date;
}
