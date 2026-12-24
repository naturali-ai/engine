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
 * One decision. `record` is the document the core wrote, which commits to the
 * content beside it; an audit reads both and trusts no other column.
 */
@Table({
  tableName: 'line_records',
  timestamps: false,
  indexes: [
    {
      name: 'line_records_line_id_event_id_unique',
      unique: true,
      fields: ['line_id', 'event_id'],
    },
    { name: 'line_records_project_id_idx', fields: ['project_id'] },
  ],
  hooks: {
    afterSync: async () => {
      await applyRowInvariants(LineRecord);
    },
  },
})
export class LineRecord extends Model {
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
}
