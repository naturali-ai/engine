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
 * A verified provider event, stored before it is acknowledged. The row outlives
 * its `raw` event, so a redelivery of its key starts nothing.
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

  @Column({ type: DataType.JSON, allowNull: true })
  declare raw: object | null;

  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'pending',
  })
  declare status: string;

  @Column({ type: DataType.STRING(32), allowNull: true })
  declare generationPublicId: string | null;

  @Column({ type: DataType.JSON, allowNull: true })
  declare error: { code: string; message: string } | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
