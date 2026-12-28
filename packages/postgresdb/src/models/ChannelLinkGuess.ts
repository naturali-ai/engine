import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Channel } from './Channel';

/** A link code that did not work, by who sent it: too many stop being read. */
@Table({
  tableName: 'channel_link_guesses',
  indexes: [
    {
      name: 'channel_link_guesses_channel_id_identifier_idx',
      fields: ['channel_id', 'identifier'],
    },
  ],
  timestamps: false,
})
export class ChannelLinkGuess extends Model {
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

  @Column({ type: DataType.STRING, allowNull: false })
  declare identifier: string;

  @Column({ type: DataType.DATE, allowNull: false })
  declare guessedAt: Date;
}
