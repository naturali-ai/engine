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
import { Decision } from './Decision';

/**
 * A pending approval an address was asked on a channel and has not answered.
 * A later question replaces it.
 */
@Table({
  tableName: 'channel_approval_questions',
  indexes: [
    {
      name: 'channel_approval_questions_channel_id_address_id_unique',
      unique: true,
      fields: ['channel_id', 'address_id'],
    },
    {
      name: 'channel_approval_questions_address_id_idx',
      fields: ['address_id'],
    },
    {
      name: 'channel_approval_questions_actor_id_idx',
      fields: ['actor_id'],
    },
    {
      name: 'channel_approval_questions_decision_id_idx',
      fields: ['decision_id'],
    },
  ],
  timestamps: false,
})
export class ChannelApprovalQuestion extends Model {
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

  /** Whose turn proposed the call: a yes said as any other approves nothing. */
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

  @ForeignKey(() => {
    return Decision;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare decisionId: number;

  @BelongsTo(
    () => {
      return Decision;
    },
    { onDelete: 'CASCADE' }
  )
  declare decision: Decision;

  /** Who asked, whose authority the yes answers with. */
  @Column({ type: DataType.JSON, allowNull: false })
  declare askedBy: object;

  /** The question's delivery: a yes counts once it was sent. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare messageKey: string;

  @Column({ type: DataType.DATE, allowNull: false })
  declare expiresAt: Date;
}
