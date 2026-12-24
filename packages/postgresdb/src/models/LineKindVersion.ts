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
 * One published version of a rule, as its author wrote it. Lines point at it
 * and audits replay it, so it never changes.
 */
@Table({
  tableName: 'line_kind_versions',
  timestamps: false,
  indexes: [
    {
      name: 'line_kind_versions_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'line_kind_versions_project_id_key_version_unique',
      unique: true,
      fields: ['project_id', 'key', 'version'],
    },
  ],
  hooks: {
    beforeValidate: (instance: LineKindVersion) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(
          PUBLIC_ID_PREFIXES.lineKindVersion
        );
      }
    },
    afterSync: async () => {
      await applyRowInvariants(LineKindVersion);
    },
  },
})
export class LineKindVersion extends Model {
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

  @Column({ type: DataType.STRING(64), allowNull: false })
  declare key: string;

  @Column({ type: DataType.INTEGER, allowNull: false })
  declare version: number;

  @Column({ type: DataType.JSON, allowNull: false })
  declare content: object;

  @Column({ type: DataType.STRING(80), allowNull: false })
  declare digest: string;

  @Column({ type: DataType.DATE, allowNull: false })
  declare createdAt: Date;
}
