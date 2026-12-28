import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Project } from './Project';

/**
 * Actors of a project acting together (`ActorGroupMember`): its policies cap
 * every check a member makes in the group's context.
 */
@Table({
  tableName: 'actor_groups',
  indexes: [
    {
      name: 'actor_groups_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'actor_groups_project_id_idx',
      fields: ['project_id'],
    },
  ],
  hooks: {
    beforeValidate: (instance: ActorGroup) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.actorGroup);
      }
    },
  },
})
export class ActorGroup extends Model {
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

  @Column({ type: DataType.TEXT, allowNull: false })
  declare name: string;

  // Public ids of the policies capping its members; queried by policy.
  @Column({ type: DataType.JSONB, allowNull: false, defaultValue: [] })
  declare policyIds: string[];

  // Public ids of the policies granting its `member` role; queried by policy.
  @Column({ type: DataType.JSONB, allowNull: false, defaultValue: [] })
  declare memberPolicyIds: string[];

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
