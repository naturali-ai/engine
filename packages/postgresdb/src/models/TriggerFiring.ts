import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { sealedColumn } from '../utils/sealedColumn';
import { Project } from './Project';
import { Trigger } from './Trigger';

@Table({
  tableName: 'trigger_firings',
  indexes: [
    {
      name: 'trigger_firings_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    // One firing per (event or signed delivery, trigger). NULLs do not collide
    // in Postgres, so a firing with no key is unconstrained.
    {
      name: 'trigger_firings_idempotency_key_unique',
      unique: true,
      fields: ['idempotency_key'],
    },
    // Drives the sweep for open firings no queue item names, the one statement
    // that runs on every scheduler tick for the lifetime of the process.
    {
      name: 'trigger_firings_status_lease_expires_at_idx',
      fields: ['status', 'lease_expires_at'],
    },
  ],
  hooks: {
    beforeValidate: (instance: TriggerFiring) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.triggerFiring);
      }
    },
  },
})
export class TriggerFiring extends Model {
  @Column({
    type: DataType.STRING(32),
    allowNull: false,
  })
  declare publicId: string;

  @ForeignKey(() => {
    return Trigger;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare triggerId: number;

  @BelongsTo(
    () => {
      return Trigger;
    },
    { onDelete: 'CASCADE' }
  )
  declare trigger: Trigger;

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

  // manual | webhook | schedule | event — how this firing started.
  @Column({ type: DataType.STRING, allowNull: false })
  declare source: string;

  // queued | running | completed | failed.
  @Column({ type: DataType.STRING, allowNull: false })
  declare status: string;

  // Effective (post-merge) input snapshot.
  @Column({ type: DataType.JSON, allowNull: true })
  declare input: Record<string, unknown> | null;

  // { target_type, result_id, status, output } — output truncated.
  @Column({ type: DataType.JSON, allowNull: true })
  declare result: Record<string, unknown> | null;

  // { code, message, meta }.
  @Column({ type: DataType.JSON, allowNull: true })
  declare error: Record<string, unknown> | null;

  /**
   * `<event_id>:<trigger_public_id>` for an event firing,
   * `<v1 digest>:<trigger_public_id>` for a webhook firing signed with the
   * timestamped scheme, null otherwise.
   *
   * It is what makes redelivery safe to attempt: the bus may hand the same
   * event to a restarted process, and the unique index turns the second
   * enqueue into a no-op rather than a second run of the target. On the
   * inbound hook it turns a replayed signed delivery into a refusal.
   */
  @Column({ type: DataType.STRING, allowNull: true })
  declare idempotencyKey: string | null;

  /**
   * The causation chain this firing dispatches under: its caller's, and for an
   * event firing its own trigger too.
   *
   * Stored rather than carried: the chain travels in `AsyncLocalStorage`, and
   * the queue runs a firing outside its caller's. With an empty chain the loop
   * guard would refuse no cycle.
   */
  @Column({ type: DataType.JSON, allowNull: true })
  declare causationChain: string[] | null;

  /** Starts made; the queue item's own count bounds them. */
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare attempts: number;

  /**
   * Until when a process of the previous release holds this event firing. Null
   * for a firing the queue runs, whose item holds the lease.
   */
  @Column({ type: DataType.DATE, allowNull: true })
  declare leaseExpiresAt: Date | null;

  // The principal the firing acted as: the trigger itself, or the caller of a
  // manual fire.
  @Column({ type: DataType.STRING, allowNull: true })
  declare actedAsPrincipalType: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare actedAsPrincipalId: string | null;

  // The authority the work runs under (`lib/workAuthority.ts`); null when it
  // has none, and such work is refused.
  @Column(sealedColumn({ attribute: 'authority', field: 'authority_sealed' }))
  declare authority: object | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare startedAt: Date | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare completedAt: Date | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
