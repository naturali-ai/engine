import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Ledger } from './Ledger';
import { Project } from './Project';

/**
 * A project's ledger that pays each actor's priced usage from that actor's
 * account, `actor:<actor id>`. One per project.
 */
@Table({
  tableName: 'actor_spend_bindings',
  hooks: {
    beforeValidate: (instance: ActorSpendBinding) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(
          PUBLIC_ID_PREFIXES.actorSpendBinding
        );
      }
    },
  },
  indexes: [
    {
      name: 'actor_spend_bindings_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'actor_spend_bindings_project_id_unique',
      unique: true,
      fields: ['project_id'],
    },
  ],
})
export class ActorSpendBinding extends Model {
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

  @ForeignKey(() => {
    return Ledger;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare ledgerId: number;

  @BelongsTo(
    () => {
      return Ledger;
    },
    { onDelete: 'CASCADE' }
  )
  declare ledger: Ledger;

  /** The account every charge is paid to. */
  @Column({ type: DataType.STRING(256), allowNull: false })
  declare toKey: string;

  /** Ledger units per US dollar: a charge is the meter's USD cost times it. */
  @Column({ type: DataType.DECIMAL, allowNull: false })
  declare unitsPerUsd: string;

  /** `at_floor` refuses at `balance <= min_balance`, `below_floor` at `<`. */
  @Column({ type: DataType.STRING(16), allowNull: false })
  declare refuseAt: string;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare description: string | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
