import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  HasOne,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Agent } from './Agent';
import { ChannelConnection } from './ChannelConnection';
import { Project } from './Project';

/**
 * A messaging surface connected to the project. Everything only one kind reads
 * is in `config` and `encryptedCredentials`, so a kind adds no column.
 */
@Table({
  tableName: 'channels',
  indexes: [
    {
      name: 'channels_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'channels_kind_routing_key_unique',
      unique: true,
      fields: ['kind', 'routing_key'],
    },
    {
      name: 'channels_project_id_idx',
      fields: ['project_id'],
    },
  ],
  hooks: {
    beforeValidate: (instance: Channel) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.channel);
      }
    },
  },
})
export class Channel extends Model {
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

  @Column({ type: DataType.STRING(32), allowNull: false })
  declare kind: string;

  @Column({
    type: DataType.BOOLEAN,
    allowNull: false,
    defaultValue: true,
  })
  declare active: boolean;

  /** Which of the kind's transports brings its messages. */
  @Column({ type: DataType.STRING(16), allowNull: false })
  declare transport: string;

  /** The provider's name for the account: an account connects one channel. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare routingKey: string;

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

  /** What a message becomes when no address action and no route decides. */
  @Column({ type: DataType.JSON, allowNull: false })
  declare action: object;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare onErrorText: string | null;

  /** The owner's words for a refused turn, keyed by reason. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare refusalTexts: { unpayable?: string; unlinked?: string } | null;

  /** The kind's own fields, none of them secret. */
  @Column({ type: DataType.JSON, allowNull: false, defaultValue: {} })
  declare config: Record<string, unknown>;

  /** Ciphertext of a JSON object. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare encryptedCredentials: string | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare credentialsExpireAt: Date | null;

  @Column({ type: DataType.INTEGER, allowNull: true })
  declare maxContextMessages: number | null;

  @Column({ type: DataType.INTEGER, allowNull: true })
  declare sessionInactivityTtlSeconds: number | null;

  /** Keys only an unrestricted credential writes; `iam:SystemTag/<key>` reads them. */
  @Column({ type: DataType.JSONB, allowNull: false, defaultValue: {} })
  declare systemTags: Record<string, string>;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;

  /** The socket it receives on; `null` where none was opened. */
  @HasOne(() => {
    return ChannelConnection;
  })
  declare connection: ChannelConnection | null;
}
