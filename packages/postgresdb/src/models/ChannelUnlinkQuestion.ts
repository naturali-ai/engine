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

/**
 * What an address was asked on a channel and has not answered: whether to
 * release it from the actor it is linked to.
 */
@Table({
  tableName: 'channel_unlink_questions',
  indexes: [
    {
      name: 'channel_unlink_questions_channel_id_address_id_unique',
      unique: true,
      fields: ['channel_id', 'address_id'],
    },
    {
      name: 'channel_unlink_questions_address_id_idx',
      fields: ['address_id'],
    },
    {
      name: 'channel_unlink_questions_actor_id_idx',
      fields: ['actor_id'],
    },
  ],
  timestamps: false,
})
export class ChannelUnlinkQuestion extends Model {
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

  /** Whom the question names: a yes releases the address from no other. */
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

  /** The event the question answers: a yes counts once its delivery was sent. */
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare askedInboundId: number;

  @Column({ type: DataType.DATE, allowNull: false })
  declare expiresAt: Date;
}
