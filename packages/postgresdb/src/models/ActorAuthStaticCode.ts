import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Project } from './Project';

/**
 * A fixed sign-in code for one address of a project, by SHA-256. While it is
 * unexpired, asking for a code for the address issues this one and delivers
 * nothing.
 */
@Table({
  tableName: 'actor_auth_static_codes',
  indexes: [
    {
      name: 'actor_auth_static_codes_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'actor_auth_static_codes_project_id_email_unique',
      unique: true,
      fields: ['project_id', 'email'],
    },
  ],
  hooks: {
    beforeValidate: (instance: ActorAuthStaticCode) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(
          PUBLIC_ID_PREFIXES.actorAuthStaticCode
        );
      }
    },
  },
})
export class ActorAuthStaticCode extends Model {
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

  /** Lower-cased. */
  @Column({ type: DataType.STRING(320), allowNull: false })
  declare email: string;

  @Column({ type: DataType.STRING(64), allowNull: false })
  declare codeHash: string;

  /** `null`: holds until deleted. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare expiresAt: Date | null;

  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare useCount: number;

  @Column({ type: DataType.DATE, allowNull: true })
  declare lastUsedAt: Date | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
