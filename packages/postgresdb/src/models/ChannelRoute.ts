import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Agent } from './Agent';
import { Channel, type ChannelStatus } from './Channel';
import { Project } from './Project';

/**
 * One `(surface, match) → action` row of a channel's routing table.
 */
@Table({
  tableName: 'channel_routes',
  indexes: [
    {
      name: 'channel_routes_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'channel_routes_channel_id_idx',
      fields: ['channel_id'],
    },
    {
      name: 'channel_routes_project_id_idx',
      fields: ['project_id'],
    },
  ],
  hooks: {
    beforeValidate: (instance: ChannelRoute) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.channelRoute);
      }
    },
  },
})
export class ChannelRoute extends Model {
  @Column({ type: DataType.STRING(32), allowNull: false })
  declare publicId: string;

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

  /** `null` matches every surface. */
  @Column({ type: DataType.STRING(64), allowNull: true })
  declare surface: string | null;

  @Column({ type: DataType.JSON, allowNull: false, defaultValue: {} })
  declare match: Record<string, unknown>;

  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare priority: number;

  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'active',
  })
  declare status: ChannelStatus;

  @ForeignKey(() => {
    return Agent;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare agentId: number | null;

  @BelongsTo(
    () => {
      return Agent;
    },
    { onDelete: 'SET NULL' }
  )
  declare agent: Agent | null;

  /** Kept once the agent is deleted, so the action still names it. */
  @Column({ type: DataType.STRING(32), allowNull: true })
  declare agentPublicId: string | null;

  @Column({ type: DataType.JSON, allowNull: false })
  declare action: object;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
