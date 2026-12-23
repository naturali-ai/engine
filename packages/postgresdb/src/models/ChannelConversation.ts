import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Actor } from './Actor';
import { Address } from './Address';
import { Channel } from './Channel';
import { Session } from './Session';

/**
 * One address's dialogue with one agent on a channel. It outlives its sessions,
 * so an expired one is replaced and the conversation keeps its actor.
 */
@Table({
  tableName: 'channel_conversations',
  indexes: [
    {
      name: 'channel_conversations_channel_address_thread_agent_unique',
      unique: true,
      fields: ['channel_id', 'address_id', 'thread', 'agent_public_id'],
    },
    {
      name: 'channel_conversations_address_id_idx',
      fields: ['address_id'],
    },
    {
      name: 'channel_conversations_actor_id_idx',
      fields: ['actor_id'],
    },
    {
      name: 'channel_conversations_session_id_idx',
      fields: ['session_id'],
    },
  ],
})
export class ChannelConversation extends Model {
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
    return Address;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare addressId: number;

  @BelongsTo(
    () => {
      return Address;
    },
    { onDelete: 'CASCADE' }
  )
  declare address: Address;

  /** The provider's thread; empty where the place has none. */
  @Column({ type: DataType.STRING, allowNull: false, defaultValue: '' })
  declare thread: string;

  @Column({ type: DataType.STRING(32), allowNull: false })
  declare agentPublicId: string;

  @ForeignKey(() => {
    return Session;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare sessionId: number | null;

  @BelongsTo(
    () => {
      return Session;
    },
    { onDelete: 'SET NULL' }
  )
  declare session: Session | null;

  /** Minted for a conversation of several people; `null` uses the address's actor. */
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

  /** The surface and id of the latest message, which a later answer is sent to. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare surface: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare lastMessageId: string | null;

  /** The kind's own state. */
  @Column({ type: DataType.JSON, allowNull: false, defaultValue: {} })
  declare state: Record<string, unknown>;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
