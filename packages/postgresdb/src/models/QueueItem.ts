import { Column, DataType, Model, Table } from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';

/** What one delivery of an item, or the last one, failed with. */
export type QueueItemError = {
  code: string;
  message: string;
  meta?: Record<string, unknown>;
};

/**
 * One unit of background work, of any queue. Read and written only by the
 * server's queue module (`packages/server/src/lib/queue`), which documents the
 * delivery rules. A completed item is deleted; a failed one stays, `failedAt`
 * set.
 *
 * No foreign key: an item names what it belongs to by `groupKey`, so any module
 * can queue work, and a handler answers for an item whose record is gone.
 */
@Table({
  tableName: 'queue_items',
  indexes: [
    {
      name: 'queue_items_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    // A key is taken while its item is still to be answered for.
    {
      name: 'queue_items_queue_dedupe_key_unique',
      unique: true,
      fields: ['queue', 'dedupe_key'],
      where: { failed_at: null },
    },
    // The claim's due set.
    {
      name: 'queue_items_queue_available_at_idx',
      fields: ['queue', 'available_at'],
      where: { failed_at: null },
    },
    // The claim's probe for an earlier item of the same thread.
    {
      name: 'queue_items_queue_thread_id_idx',
      fields: ['queue', 'thread', 'id'],
      where: { failed_at: null },
    },
    {
      name: 'queue_items_queue_group_key_idx',
      fields: ['queue', 'group_key'],
    },
  ],
  hooks: {
    beforeValidate: (instance: QueueItem) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.queueItem);
      }
    },
  },
})
export class QueueItem extends Model {
  /** Every event spends some. BIGINT reads back as a string. */
  @Column({ type: DataType.BIGINT, primaryKey: true, autoIncrement: true })
  declare id: string;

  @Column({ type: DataType.STRING(32), allowNull: false })
  declare publicId: string;

  /** The registered queue's name. */
  @Column({ type: DataType.STRING(64), allowNull: false })
  declare queue: string;

  /** Items sharing one run one at a time, in `id` order. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare thread: string | null;

  /** What the item belongs to: how its module counts, releases and discards. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare groupKey: string | null;

  /** Unique within the queue while the item is neither done nor failed. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare dedupeKey: string | null;

  @Column({ type: DataType.JSON, allowNull: false })
  declare payload: Record<string, unknown>;

  @Column({ type: DataType.DATE, allowNull: false, defaultValue: DataType.NOW })
  declare availableAt: Date;

  /** NULL while no worker holds the item. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare claimedAt: Date | null;

  /** Past it, a claimed item's worker is taken for dead. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare leaseExpiresAt: Date | null;

  /**
   * Claims made. Only ever grows, so a holder is fenced by the value its own
   * claim wrote.
   */
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare attempts: number;

  /** Attempts that threw or were interrupted: what a queue's limit counts. */
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare failures: number;

  /** The latest failure. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare error: QueueItemError | null;

  /**
   * When the handler began what must not happen twice: from then on the item is
   * finished or failed, never run again.
   */
  @Column({ type: DataType.DATE, allowNull: true })
  declare effectStartedAt: Date | null;

  /** Set once the queue's last handler ran: the item is never claimed again. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare failedAt: Date | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
