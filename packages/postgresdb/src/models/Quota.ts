import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  HasMany,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Organization } from './Organization';
import { Project } from './Project';
import { QuotaWindowCounter } from './QuotaWindowCounter';

@Table({
  tableName: 'quotas',
  indexes: [
    {
      name: 'quotas_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    { name: 'quotas_project_id_idx', fields: ['project_id'] },
    { name: 'quotas_organization_id_idx', fields: ['organization_id'] },
    {
      name: 'quotas_project_id_scope_scope_ref_metric_idx',
      fields: ['project_id', 'scope', 'scope_ref', 'metric'],
    },
  ],
  hooks: {
    beforeValidate: (instance: Quota) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.quota);
      }
    },
  },
})
export class Quota extends Model {
  @Column({
    type: DataType.STRING(32),
    allowNull: false,
  })
  declare publicId: string;

  @ForeignKey(() => {
    return Project;
  })
  /** NULL on an organization's quota; exactly one of the two is set. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare projectId: number | null;

  @BelongsTo(
    () => {
      return Project;
    },
    { onDelete: 'CASCADE' }
  )
  declare project: Project | null;

  @ForeignKey(() => {
    return Organization;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare organizationId: number | null;

  @BelongsTo(
    () => {
      return Organization;
    },
    { foreignKey: 'organizationId', as: 'organization', onDelete: 'CASCADE' }
  )
  declare organization: Organization | null;

  /** `project` | `api_key` | `agent` | `actor` | `actor_group` | `organization` | `ai_provider`. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare scope: string;

  /** Public id of the key/agent/actor/provider; NULL = all entities of that scope type. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare scopeRef: string | null;

  /** `requests` | `tokens` | `cost_usd` | `storage_bytes` | `runs` | `triggers` | `channels` | `units`. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare metric: string;

  /**
   * Which of the app's own events a `units` cap counts, such as `case`; NULL on
   * every other metric. Part of the quota's identity, like `meterType`.
   */
  @Column({ type: DataType.STRING(64), allowNull: true })
  declare unit: string | null;

  /**
   * Whether a `units` cap holds each `key` its reports name to the limit apart.
   * Part of the quota's identity, like `unit`.
   */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: false })
  declare perKey: boolean;

  /**
   * Whether a `runs` cap counts, and refuses, direct knowledge searches;
   * false on every other metric. Not part of the quota's identity.
   */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: false })
  declare countSearches: boolean;

  /** `rolling_1m` | `rolling_1h` | `rolling_24h` | `calendar_month` | `current`. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare window: string;

  @Column({ type: DataType.DECIMAL, allowNull: false })
  declare limit: string;

  /** `enforce` (refuses) | `monitor` (fires and audits, never refuses). */
  @Column({ type: DataType.STRING, allowNull: false, defaultValue: 'enforce' })
  declare mode: string;

  /**
   * `block` | `allow` — whether an `enforce` cap refuses generations over an
   * unpriced blackout (a window whose metered events none are priced). Only
   * `cost_usd` has the pricing dependency, so other metrics keep NULL; a NULL
   * on a `cost_usd` row means `block`.
   */
  @Column({ type: DataType.STRING, allowNull: true })
  declare onUnpriced: string | null;

  /**
   * Which meter a `cost_usd` cap answers for (`llm_tokens`, `storage`, …).
   * NULL is every meter, which an operator pricing a platform meter would
   * otherwise silently add to every tenant's one project-wide cost slot. Part of the quota's identity, so it is
   * immutable and disambiguates two caps over the same scope/metric/window.
   */
  @Column({ type: DataType.STRING, allowNull: true })
  declare meterType: string | null;

  /**
   * A `cost_usd` cap counts only providers whose system tags carry a listed
   * value under one of these keys; NULL counts every provider. Part of the
   * quota's identity, like `meterType`.
   */
  @Column({ type: DataType.JSON, allowNull: true })
  declare providerSystemTags: Record<string, string[]> | null;

  /** Providers whose system tags carry a listed value here are not counted. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare excludeProviderSystemTags: Record<string, string[]> | null;

  /**
   * Webhook fire state: `quotas.exceeded` fires once per window. A `perKey`
   * quota keeps it on each key's `QuotaWindowCounter`.
   */
  @Column({ type: DataType.STRING, allowNull: true })
  declare firedWindowKey: string | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare lastFiredAt: Date | null;

  @HasMany(() => {
    return QuotaWindowCounter;
  })
  declare counters: QuotaWindowCounter[];

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
