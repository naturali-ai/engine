import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Actor } from './Actor';
import { ActorGroup } from './ActorGroup';

/** An actor in a group, once per group, with its role there. */
@Table({
  tableName: 'actor_group_members',
  indexes: [
    {
      name: 'actor_group_members_actor_group_id_actor_id_unique',
      unique: true,
      fields: ['actor_group_id', 'actor_id'],
    },
    {
      name: 'actor_group_members_actor_id_idx',
      fields: ['actor_id'],
    },
  ],
})
export class ActorGroupMember extends Model {
  @ForeignKey(() => {
    return ActorGroup;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare actorGroupId: number;

  @BelongsTo(
    () => {
      return ActorGroup;
    },
    { onDelete: 'CASCADE' }
  )
  declare actorGroup: ActorGroup;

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

  /** The actor's public id, which a page of members is ordered by. */
  @Column({ type: DataType.STRING(32), allowNull: false })
  declare actorPublicId: string;

  /** `admin` or `member`. */
  @Column({ type: DataType.STRING(16), allowNull: false })
  declare role: string;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
