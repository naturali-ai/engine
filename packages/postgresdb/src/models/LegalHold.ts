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
 * A duty to keep what the supervisions of a project hold. While one is active
 * the database erases no content of theirs, and the row goes with no project.
 */
@Table({
  tableName: 'legal_holds',
  timestamps: false,
  indexes: [
    {
      name: 'legal_holds_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    { name: 'legal_holds_project_id_idx', fields: ['project_id'] },
  ],
  hooks: {
    beforeValidate: (instance: LegalHold) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.legalHold);
      }
    },
    afterSync: async () => {
      await applyRowInvariants(LegalHold);
    },
  },
})
export class LegalHold extends Model {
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

  /** Null once erased, as who made it and who released it. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare reason: string | null;

  @Column({ type: DataType.JSON, allowNull: true })
  declare createdBy: object | null;

  @Column({ type: DataType.DATE, allowNull: false })
  declare createdAt: Date;

  @Column({ type: DataType.JSON, allowNull: true })
  declare releasedBy: object | null;

  @Column({ type: DataType.DATE, allowNull: true })
  declare releasedAt: Date | null;
}
