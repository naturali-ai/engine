import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Address } from './Address';
import { Channel } from './Channel';
import { ChannelConversation } from './ChannelConversation';

/**
 * What a channel has to handle: a verified provider event, stored before it is
 * acknowledged, or the continuation of a turn one began. The row outlives its
 * content, so a redelivery of its key starts nothing, and `status` ends as its
 * one outcome.
 */
@Table({
  tableName: 'channel_inbound',
  indexes: [
    {
      name: 'channel_inbound_channel_id_dedupe_key_unique',
      unique: true,
      fields: ['channel_id', 'dedupe_key'],
    },
    {
      name: 'channel_inbound_channel_id_message_key_unique',
      unique: true,
      fields: ['channel_id', 'message_key'],
    },
    {
      name: 'channel_inbound_channel_conversation_id_idx',
      fields: ['channel_conversation_id'],
    },
    {
      name: 'channel_inbound_address_id_idx',
      fields: ['address_id'],
    },
  ],
})
export class ChannelInbound extends Model {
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
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare addressId: number | null;

  @BelongsTo(
    () => {
      return Address;
    },
    { onDelete: 'CASCADE' }
  )
  declare address: Address | null;

  @ForeignKey(() => {
    return ChannelConversation;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare channelConversationId: number | null;

  @BelongsTo(
    () => {
      return ChannelConversation;
    },
    { onDelete: 'CASCADE' }
  )
  declare channelConversation: ChannelConversation | null;

  @Column({ type: DataType.STRING, allowNull: false })
  declare dedupeKey: string;

  /** `provider`, or `continuation` of a turn that left work pending. */
  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'provider',
  })
  declare source: string;

  /** The event as received, or what a continuation runs; deleted once settled. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare raw: object | null;

  /** What routing made of it: the message, and what answers it; deleted with it. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare turn: object | null;

  /** The provider's id of the message. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare messageId: string | null;

  /** The message's place and id: one two events report is handled once. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare messageKey: string | null;

  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'pending',
  })
  declare status: string;

  /** Why it ended as it did, where `status` alone does not say. */
  @Column({ type: DataType.STRING(32), allowNull: true })
  declare reason: string | null;

  @Column({ type: DataType.STRING(32), allowNull: true })
  declare generationPublicId: string | null;

  @Column({ type: DataType.JSON, allowNull: true })
  declare error: { code: string; message: string } | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
