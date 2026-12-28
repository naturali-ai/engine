import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Actor } from './Actor';
import { Channel } from './Channel';
import { Project } from './Project';

/**
 * An actor's request to be linked to an address of a channel: a code by its
 * SHA-256, then the address that sent it, until that address confirms. It
 * outlives its actor and its channel, for what it has left to erase.
 */
@Table({
  tableName: 'actor_channel_links',
  indexes: [
    {
      name: 'actor_channel_links_code_hash_unique',
      unique: true,
      fields: ['code_hash'],
    },
    {
      name: 'actor_channel_links_actor_id_created_at_idx',
      fields: ['actor_id', 'created_at'],
    },
    {
      name: 'actor_channel_links_channel_id_identifier_idx',
      fields: ['channel_id', 'identifier'],
    },
    {
      name: 'actor_channel_links_binding_idx',
      fields: ['project_id', 'identifier'],
      where: { status: 'binding' },
    },
  ],
  updatedAt: false,
})
export class ActorChannelLink extends Model {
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
    return Channel;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare channelId: number | null;

  @BelongsTo(
    () => {
      return Channel;
    },
    { onDelete: 'SET NULL' }
  )
  declare channel: Channel | null;

  @ForeignKey(() => {
    return Actor;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare actorId: number | null;

  @BelongsTo(
    () => {
      return Actor;
    },
    { onDelete: 'SET NULL' }
  )
  declare actor: Actor | null;

  @Column({ type: DataType.STRING(64), allowNull: false })
  declare codeHash: string;

  /**
   * `issued` until an address sends the code, `confirming` until it answers,
   * `binding` once it said yes, until what it held is erased and it is told so,
   * then `spent`.
   */
  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'issued',
  })
  declare status: 'issued' | 'confirming' | 'binding' | 'spent';

  /** The address that sent the code; `null` until one does. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare identifier: string | null;

  /** The event the question answers: a yes counts once its delivery was sent. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare askedInboundId: number | null;

  /** The event of the yes, which ends the link when it settles. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare confirmedInboundId: number | null;

  /** Whether the address spoke as another, whose conversations are left to erase. */
  @Column({
    type: DataType.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  })
  declare erases: boolean;

  /** The actor minted for the address, left to delete. */
  @Column({ type: DataType.STRING(32), allowNull: true })
  declare mintedActorPublicId: string | null;

  /** Of the code, then of the confirmation. */
  @Column({ type: DataType.DATE, allowNull: false })
  declare expiresAt: Date;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;
}
