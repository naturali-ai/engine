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
 * An answer to send to the provider, written with the message it carries.
 * `status` ends as `sent` or `failed`.
 */
@Table({
  tableName: 'channel_deliveries',
  indexes: [
    {
      name: 'channel_deliveries_channel_id_message_key_unique',
      unique: true,
      fields: ['channel_id', 'message_key'],
    },
    {
      name: 'channel_deliveries_address_id_idx',
      fields: ['address_id'],
    },
    {
      name: 'channel_deliveries_provider_message_ids_gin_idx',
      using: 'gin',
      fields: ['provider_message_ids'],
    },
  ],
})
export class ChannelDelivery extends Model {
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

  /** What it answers, so one answer is written once. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare messageKey: string;

  @Column({ type: DataType.STRING, allowNull: false })
  declare surface: string;

  /** The provider's id of the message it answers. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare answersMessageId: string | null;

  /** The answer, then the provider requests left to send; deleted once settled. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare payload: object | null;

  /** The provider's ids of the messages it posted, which its reports name. */
  @Column({
    type: DataType.ARRAY(DataType.STRING),
    allowNull: false,
    defaultValue: [],
  })
  declare providerMessageIds: string[];

  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'pending',
  })
  declare status: string;

  @Column({ type: DataType.JSON, allowNull: true })
  declare error: { code: string; message: string } | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
