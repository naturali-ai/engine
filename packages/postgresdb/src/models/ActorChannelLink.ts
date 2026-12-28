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
 * SHA-256, then the address that sent it, until that address confirms.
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
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare channelId: number;

  @BelongsTo(
    () => {
      return Channel;
    },
    { onDelete: 'CASCADE' }
  )
  declare channel: Channel;

  @ForeignKey(() => {
    return Actor;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare actorId: number;

  @BelongsTo(
    () => {
      return Actor;
    },
    { onDelete: 'CASCADE' }
  )
  declare actor: Actor;

  @Column({ type: DataType.STRING(64), allowNull: false })
  declare codeHash: string;

  /**
   * `issued` until an address sends the code, `confirming` until it answers,
   * then `spent`.
   */
  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'issued',
  })
  declare status: 'issued' | 'confirming' | 'spent';

  /** The address that sent the code; `null` until one does. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare identifier: string | null;

  /** The event the question answers: a yes counts once its delivery was sent. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare askedInboundId: number | null;

  /** What the app stated the person reads; `null` leaves the channel's. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare language: string | null;

  /**
   * Whether the cases and memories of the actor created for the address go to
   * this one, as the person chose in the app, or are erased.
   */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: true })
  declare bringCases: boolean;

  /**
   * Whether the question said what becomes of them. A yes to one that did not
   * neither moves nor erases any: the question is asked again.
   */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: false })
  declare casesStated: boolean;

  /** Whether the question said that accounts connected here are disconnected. */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: false })
  declare connectionsStated: boolean;

  /** Of the code, then of the confirmation. */
  @Column({ type: DataType.DATE, allowNull: false })
  declare expiresAt: Date;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;
}
