import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { applyRowInvariants } from '../rowInvariants';
import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Project } from './Project';

/**
 * A person or a program halting every new action of a project. Several may be
 * active, each with its own release, and one is enough to hold.
 */
@Table({
  tableName: 'action_stops',
  timestamps: false,
  indexes: [
    {
      name: 'action_stops_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'action_stops_project_id_active_idx',
      fields: ['project_id'],
      where: { released_at: null },
    },
  ],
  hooks: {
    beforeValidate: (instance: ActionStop) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.actionStop);
      }
    },
    afterSync: async () => {
      await applyRowInvariants(ActionStop);
    },
  },
})
export class ActionStop extends Model {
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
  declare reason: string;

  @Column({ type: DataType.JSON, allowNull: false })
  declare createdBy: object;

  @Column({ type: DataType.DATE, allowNull: false })
  declare createdAt: Date;

  @Column({ type: DataType.JSON, allowNull: true })
  declare releasedBy: object | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare releasedAt: Date | null;
}
