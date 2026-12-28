import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  HasMany,
  Model,
  Op,
  Table,
} from '@ttoss/postgresdb';

import { applyRowInvariants } from '../rowInvariants';
import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Observation } from './Observation';
import { Project } from './Project';

/**
 * The readings one observer makes of one thing, in the order they commit.
 * `last_seq` counts them, withdrawals included, and moves only by an
 * observation.
 */
@Table({
  tableName: 'observation_streams',
  timestamps: false,
  indexes: [
    {
      name: 'observation_streams_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'observation_streams_reading_unique',
      unique: true,
      fields: ['project_id', 'subject', 'name', 'observer_identity'],
    },
    {
      name: 'observation_streams_project_id_observer_identity_idx',
      fields: ['project_id', 'observer_identity'],
    },
    {
      name: 'observation_streams_moved_idx',
      fields: ['id'],
      where: { moved_at: { [Op.ne]: null } },
    },
  ],
  hooks: {
    beforeValidate: (instance: ObservationStream) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(
          PUBLIC_ID_PREFIXES.observationStream
        );
      }
    },
    afterSync: async () => {
      await applyRowInvariants(ObservationStream);
    },
  },
})
export class ObservationStream extends Model {
  /** Streams only accumulate. BIGINT reads back as a string. */
  @Column({ type: DataType.BIGINT, primaryKey: true, autoIncrement: true })
  declare id: string;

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

  /** A code of this row alone once its observations are erased, as `subject`. */
  @Column({ type: DataType.TEXT, allowNull: false })
  declare observerIdentity: string;

  @Column({ type: DataType.TEXT, allowNull: false })
  declare subject: string;

  @Column({ type: DataType.TEXT, allowNull: false })
  declare name: string;

  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare lastSeq: number;

  /**
   * Since when some supervision that watches it may be behind, or null. Not a
   * second sequence to compare with: the planner knows how many rows are null.
   */
  @Column({ type: DataType.DATE, allowNull: true })
  declare movedAt: Date | null;

  @HasMany(
    () => {
      return Observation;
    },
    { foreignKey: 'streamId', constraints: false }
  )
  declare observations: Observation[];
}
