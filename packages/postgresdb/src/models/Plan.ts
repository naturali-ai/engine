import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Project } from './Project';

/** A limit a plan names, over whichever subscriber holds the plan. */
export type PlanQuota = {
  metric: string;
  unit: string | null;
  /** Stored only when true. */
  per_key?: boolean;
  window: string;
  limit: number;
  mode: string;
  on_unpriced: string | null;
  meter_type: string | null;
};

/**
 * What a project sells: the quotas, policies and features a subscriber is under
 * in each state of its subscription. It names no price and no payment provider.
 */
@Table({
  tableName: 'plans',
  indexes: [
    { name: 'plans_public_id_unique', unique: true, fields: ['public_id'] },
    { name: 'plans_project_id_idx', fields: ['project_id'] },
  ],
  hooks: {
    beforeValidate: (instance: Plan) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.plan);
      }
    },
  },
})
export class Plan extends Model {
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

  @Column({ type: DataType.TEXT, allowNull: false })
  declare name: string;

  /** How long a past-due subscription stays under what `active` names. */
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare gracePeriodSeconds: number;

  @Column({ type: DataType.JSON, allowNull: false })
  declare activeQuotas: PlanQuota[];

  @Column({ type: DataType.JSON, allowNull: false })
  declare pastDueQuotas: PlanQuota[];

  @Column({ type: DataType.JSON, allowNull: false })
  declare endedQuotas: PlanQuota[];

  // Public ids of the policies each state names; queried by policy.
  @Column({ type: DataType.JSONB, allowNull: false })
  declare activePolicyIds: string[];

  @Column({ type: DataType.JSONB, allowNull: false })
  declare pastDuePolicyIds: string[];

  @Column({ type: DataType.JSONB, allowNull: false })
  declare endedPolicyIds: string[];

  // The features each state lists.
  @Column({ type: DataType.JSON, allowNull: false, defaultValue: [] })
  declare activeFeatures: string[];

  @Column({ type: DataType.JSON, allowNull: false, defaultValue: [] })
  declare pastDueFeatures: string[];

  @Column({ type: DataType.JSON, allowNull: false, defaultValue: [] })
  declare endedFeatures: string[];

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
