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
 * What a supervision reads that its config alone decides, once for each who may
 * observe it. A reading of theirs wakes it while it is open, and no other.
 */
@Table({
  tableName: 'supervision_watches',
  timestamps: false,
  indexes: [
    {
      name: 'supervision_watches_reading_idx',
      fields: ['project_id', 'subject', 'name', 'observer_identity'],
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

  @Column({
    type: DataType.TEXT,
    allowNull: false,
    defaultValue: '',
    primaryKey: true,
  })
  declare observerIdentity: string;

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
