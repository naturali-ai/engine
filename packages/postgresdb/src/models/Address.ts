import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Actor } from './Actor';
import { Agent } from './Agent';
import { Project } from './Project';

/**
 * What a channel identifier names: a person's own conversation, or the place a
 * shared one happens in. Of the project, so a reconnected channel keeps it.
 */
@Table({
  tableName: 'addresses',
  indexes: [
    {
      name: 'addresses_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'addresses_project_id_identifier_unique',
      unique: true,
      fields: ['project_id', 'identifier'],
    },
    {
      name: 'addresses_actor_id_idx',
      fields: ['actor_id'],
    },
  ],
  hooks: {
    beforeValidate: (instance: Address) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.address);
      }
    },
  },
})
export class Address extends Model {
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

  /** `<kind>:<prefix>:<place>`. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare identifier: string;

  @Column({ type: DataType.STRING(32), allowNull: false })
  declare kind: string;

  @Column({ type: DataType.STRING, allowNull: true })
  declare displayName: string | null;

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

  /** The caller bound the actor, so erasing the address keeps it; else the address minted it. */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: false })
  declare actorBound: boolean;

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

  /** The address's own action; `null` leaves the decision to the routes. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare action: object | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare lastMessageAt: Date | null;

  /** Digest of the last fixed text sent, read by its `repeat` policy. */
  @Column({ type: DataType.STRING(64), allowNull: true })
  declare lastMessageKey: string | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
