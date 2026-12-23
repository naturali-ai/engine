import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Webhook } from './Webhook';

@Table({
  tableName: 'webhook_deliveries',
  indexes: [
    {
      name: 'webhook_deliveries_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    // The sweep for queued deliveries no queue item names.
    {
      name: 'webhook_deliveries_status_next_attempt_at_idx',
      fields: ['status', 'next_attempt_at'],
    },
    // One delivery per (webhook, event), however often the event is run. NULLs
    // do not collide, so a redelivery is a row of its own.
    {
      name: 'webhook_deliveries_webhook_id_event_id_unique',
      unique: true,
      fields: ['webhook_id', 'event_id'],
    },
  ],
  hooks: {
    beforeValidate: (instance: WebhookDelivery) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(
          PUBLIC_ID_PREFIXES.webhookDelivery
        );
      }
    },
  },
})
export class WebhookDelivery extends Model {
  @Column({
    type: DataType.STRING(32),
    allowNull: false,
  })
  declare publicId: string;

  @ForeignKey(() => {
    return Webhook;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare webhookId: number;

  @BelongsTo(
    () => {
      return Webhook;
    },
    { onDelete: 'CASCADE' }
  )
  declare webhook: Webhook;

  @Column({
    type: DataType.STRING,
    allowNull: false,
  })
  declare eventType: string;

  /** The event's `id`; null on a redelivery, which repeats another row. */
  @Column({ type: DataType.STRING(64), allowNull: true })
  declare eventId: string | null;

  @Column({
    type: DataType.JSON,
    allowNull: false,
  })
  declare payload: object;

  @Column({
    type: DataType.ENUM('queued', 'completed', 'failed'),
    allowNull: false,
    defaultValue: 'queued',
  })
  declare status: 'queued' | 'completed' | 'failed';

  @Column({
    type: DataType.INTEGER,
    allowNull: true,
  })
  declare statusCode: number | null;

  @Column({
    type: DataType.INTEGER,
    allowNull: false,
    defaultValue: 0,
  })
  declare attempts: number;

  @Column({
    type: DataType.DATE,
    allowNull: true,
  })
  declare lastAttemptAt: Date | null;

  @Column({
    type: DataType.TEXT,
    allowNull: true,
  })
  declare responseBody: string | null;

  /**
   * When the next attempt is due, as the API shows it: the time the delivery's
   * queue item becomes claimable. Null once the delivery completed or failed.
   */
  @Column({
    type: DataType.DATE,
    allowNull: true,
  })
  declare nextAttemptAt: Date | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
