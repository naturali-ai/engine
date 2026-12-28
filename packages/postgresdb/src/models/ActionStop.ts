import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Op,
  Sequelize,
  Table,
} from '@ttoss/postgresdb';

import { applyRowInvariants } from '../rowInvariants';
import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Project } from './Project';

/**
 * A person or a program halting every new action of a project. Several may be
 * active, each with its own release, and one is enough to hold.
 */
@Table({
  tableName: 'action_stops',
  timestamps: false,
  indexes: [
    {
      name: 'action_stops_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    { name: 'action_stops_project_id_idx', fields: ['project_id'] },
    {
      name: 'action_stops_project_id_idempotency_key_identity_unique',
      unique: true,
      fields: [
        'project_id',
        'idempotency_key',
        Sequelize.literal("((created_by ->> 'identity'::text))"),
      ],
      where: { idempotency_key: { [Op.ne]: null } },
    },
  ],
  hooks: {
    beforeValidate: (instance: ActionStop) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.actionStop);
      }
    },
    afterSync: async () => {
      await applyRowInvariants(ActionStop);
    },
  },
})
export class ActionStop extends Model {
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

  /** Of the `identity` in `createdBy`, so nobody's key refuses another's stop. */
  @Column({ type: DataType.STRING, allowNull: true })
  declare idempotencyKey: string | null;
}
