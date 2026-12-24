import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { applyRowInvariants } from '../rowInvariants';
import { Line } from './Line';
import { Project } from './Project';

/**
 * What a line reads that its config alone decides. A reading here wakes the line
 * while it is open.
 */
@Table({
  tableName: 'line_watches',
  timestamps: false,
  indexes: [
    {
      name: 'line_watches_project_id_subject_name_idx',
      fields: ['project_id', 'subject', 'name'],
    },
  ],
  hooks: {
    afterSync: async () => {
      await applyRowInvariants(LineWatch);
    },
  },
})
export class LineWatch extends Model {
  @ForeignKey(() => {
    return Line;
  })
  @Column({ type: DataType.INTEGER, allowNull: false, primaryKey: true })
  declare lineId: number;

  @BelongsTo(
    () => {
      return Line;
    },
    { onDelete: 'NO ACTION' }
  )
  declare line: Line;

  @Column({ type: DataType.TEXT, allowNull: false, primaryKey: true })
  declare subject: string;

  @Column({ type: DataType.TEXT, allowNull: false, primaryKey: true })
  declare name: string;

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
}
