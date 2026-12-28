import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { applyRowInvariants } from '../rowInvariants';
import { Project } from './Project';
import { Supervision } from './Supervision';

/**
 * What a supervision reads that its config alone decides. A reading here wakes
 * the supervision while it is open.
 */
@Table({
  tableName: 'supervision_watches',
  timestamps: false,
  indexes: [
    {
      name: 'supervision_watches_project_id_subject_name_idx',
      fields: ['project_id', 'subject', 'name'],
    },
  ],
  hooks: {
    afterSync: async () => {
      await applyRowInvariants(SupervisionWatch);
    },
  },
})
export class SupervisionWatch extends Model {
  @ForeignKey(() => {
    return Supervision;
  })
  @Column({ type: DataType.INTEGER, allowNull: false, primaryKey: true })
  declare supervisionId: number;

  @BelongsTo(
    () => {
      return Supervision;
    },
    { onDelete: 'NO ACTION' }
  )
  declare supervision: Supervision;

  @Column({ type: DataType.TEXT, allowNull: false, primaryKey: true })
  declare subject: string;

  @Column({ type: DataType.TEXT, allowNull: false, primaryKey: true })
  declare name: string;

  /** The identities of who may observe it: nobody else wakes the supervision. */
  @Column({
    type: DataType.ARRAY(DataType.TEXT),
    allowNull: false,
    defaultValue: [],
  })
  declare observers: string[];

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
