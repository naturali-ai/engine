import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Channel } from './Channel';

/**
 * The socket a channel receives on: which process holds it and how the next one
 * resumes it.
 */
@Table({
  tableName: 'channel_connections',
  indexes: [
    {
      name: 'channel_connections_channel_id_unique',
      unique: true,
      fields: ['channel_id'],
    },
  ],
})
export class ChannelConnection extends Model {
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

  @Column({ type: DataType.JSON, allowNull: true })
  declare resumeState: Record<string, unknown> | null;

  /** Why the provider refused it for good; a change to the channel clears it. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare rejection: {
    code: string;
    message: string;
    meta?: Record<string, unknown>;
  } | null;

  @Column({ type: DataType.STRING(64), allowNull: true })
  declare leaseToken: string | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare leaseExpiresAt: Date | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
