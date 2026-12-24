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
 * One published version of a rule, as its author wrote it. Supervisions point
 * at it and audits replay it, so it never changes.
 */
@Table({
  tableName: 'supervision_kind_versions',
  timestamps: false,
  indexes: [
    {
      name: 'supervision_kind_versions_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'supervision_kind_versions_project_id_key_version_unique',
      unique: true,
      fields: ['project_id', 'key', 'version'],
    },
  ],
  hooks: {
    beforeValidate: (instance: SupervisionKindVersion) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(
          PUBLIC_ID_PREFIXES.supervisionKindVersion
        );
      }
    },
    afterSync: async () => {
      await applyRowInvariants(SupervisionKindVersion);
    },
  },
})
export class SupervisionKindVersion extends Model {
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
