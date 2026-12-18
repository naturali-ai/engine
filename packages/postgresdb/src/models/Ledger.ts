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
 * A book of accounts in one unit. `unit` and `scale` never change: every
 * stored amount is an integer count of `10^-scale` units.
 */
@Table({
  tableName: 'ledgers',
  hooks: {
    beforeValidate: (instance: Ledger) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.ledger);
      }
    },
  },
  indexes: [
    {
      name: 'ledgers_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'ledgers_project_id_name_unique',
      unique: true,
      fields: ['project_id', 'name'],
    },
  ],
})
export class Ledger extends Model {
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

  @Column({ type: DataType.STRING, allowNull: false })
  declare name: string;

  @Column({ type: DataType.STRING(64), allowNull: false })
  declare unit: string;

  @Column({ type: DataType.INTEGER, allowNull: false })
  declare scale: number;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare description: string | null;

  @Column({ type: DataType.JSONB, allowNull: true })
  declare metadata: Record<string, unknown> | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
