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
 * One decision. `record` is the document the core wrote, which commits to the
 * content beside it. `settles` and `action_until` follow from the two and are
 * committed to by neither: an audit compares them only with the supervision, and
 * `stops_seen` with nothing.
 */
@Table({
  tableName: 'supervision_records',
  timestamps: false,
  indexes: [
    {
      name: 'supervision_records_supervision_id_event_id_unique',
      unique: true,
      fields: ['supervision_id', 'event_id'],
    },
    { name: 'supervision_records_project_id_idx', fields: ['project_id'] },
  ],
  hooks: {
    afterSync: async () => {
      await applyRowInvariants(SupervisionRecord);
    },
  },
})
export class SupervisionRecord extends Model {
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

  @Column({ type: DataType.INTEGER, allowNull: false, primaryKey: true })
  declare generation: number;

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

  /** `null` for the clock. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare eventId: string | null;

  @Column({ type: DataType.JSONB, allowNull: false })
  declare record: object;

  @Column({ type: DataType.JSON, allowNull: true })
  declare input: unknown;

  @Column({ type: DataType.JSON, allowNull: false })
  declare principal: object;

  @Column({ type: DataType.JSON, allowNull: true })
  declare action: object | null;

  /** After this record. */
  @Column({ type: DataType.JSON, allowNull: false })
  declare memory: object;

  /** In hexadecimal, by the content each one hides. */
  @Column({ type: DataType.JSON, allowNull: false })
  declare salts: Record<string, string>;

  /** Whether a person ended the open action here. */
  @Column({ type: DataType.BOOLEAN, allowNull: false })
  declare settles: boolean;

  /** Until when the action decided here may be done; `null` without one. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare actionUntil: Date | null;

  /** How many stops the project had when this was decided. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare stopsSeen: number | null;
}
