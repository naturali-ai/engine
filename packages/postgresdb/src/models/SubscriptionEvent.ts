import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Subscription } from './Subscription';

/**
 * An event a subscription received, once per id, so one sent again changes
 * nothing. Internal table: an event is answered by its id, so it has no
 * `publicId`.
 */
@Table({
  tableName: 'subscription_events',
  timestamps: true,
  updatedAt: false,
  indexes: [
    {
      name: 'subscription_events_subscription_id_event_id_unique',
      unique: true,
      fields: ['subscription_id', 'event_id'],
    },
  ],
})
export class SubscriptionEvent extends Model {
  /** Rows only accumulate. BIGINT reads back as a string. */
  @Column({ type: DataType.BIGINT, primaryKey: true, autoIncrement: true })
  declare id: string;

  @ForeignKey(() => {
    return Subscription;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare subscriptionId: number;

  @BelongsTo(
    () => {
      return Subscription;
    },
    { onDelete: 'CASCADE' }
  )
  declare subscription: Subscription;

  @Column({ type: DataType.STRING(255), allowNull: false })
  declare eventId: string;

  @Column({ type: DataType.DATE, allowNull: false })
  declare occurredAt: Date;

  /** Whether it changed the subscription, or arrived after a newer one. */
  @Column({ type: DataType.BOOLEAN, allowNull: false })
  declare applied: boolean;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;
}
