import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Actor } from './Actor';
import { ActorGroup } from './ActorGroup';
import { Plan } from './Plan';
import { Project } from './Project';

/**
 * An actor's or an actor group's subscription to a plan, exactly one of them,
 * as the last event its gateway reported states it.
 */
@Table({
  tableName: 'subscriptions',
  indexes: [
    {
      name: 'subscriptions_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'subscriptions_project_id_external_reference_unique',
      unique: true,
      fields: ['project_id', 'external_reference'],
    },
    // The plan every check of a subscriber reads.
    { name: 'subscriptions_actor_id_idx', fields: ['actor_id'] },
    { name: 'subscriptions_actor_group_id_idx', fields: ['actor_group_id'] },
    { name: 'subscriptions_plan_id_idx', fields: ['plan_id'] },
  ],
  hooks: {
    beforeValidate: (instance: Subscription) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.subscription);
      }
    },
  },
})
export class Subscription extends Model {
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
    return Plan;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare planId: number;

  @BelongsTo(
    () => {
      return Plan;
    },
    { onDelete: 'RESTRICT' }
  )
  declare plan: Plan;

  @ForeignKey(() => {
    return Actor;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare actorId: number | null;

  @BelongsTo(
    () => {
      return Actor;
    },
    { onDelete: 'CASCADE' }
  )
  declare actor: Actor | null;

  @ForeignKey(() => {
    return ActorGroup;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare actorGroupId: number | null;

  @BelongsTo(
    () => {
      return ActorGroup;
    },
    { onDelete: 'CASCADE' }
  )
  declare actorGroup: ActorGroup | null;

  /** The gateway's own id for it, which its events name. */
  @Column({ type: DataType.STRING(255), allowNull: false })
  declare externalReference: string;

  /** `active`, `past_due`, `paused` or `ended`. */
  @Column({ type: DataType.STRING(16), allowNull: false })
  declare status: string;

  /** When it became past due, which the plan's grace period counts from. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare pastDueSince: Date | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare currentPeriodStart: Date | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare currentPeriodEnd: Date | null;

  /** When the gateway will end it; only the event that ends it does. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare endsAt: Date | null;

  /** When the event it states occurred; an older one changes nothing. */
  @Column({ type: DataType.DATE, allowNull: false })
  declare lastEventAt: Date;

  /** The window each of the plan's quotas last announced a breach in. */
  @Column({ type: DataType.JSON, allowNull: false, defaultValue: {} })
  declare firedQuotaWindows: Record<string, string>;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
