import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Project } from './Project';

/**
 * One request for an emailed sign-in code, counted by the per-address and
 * per-project limits whether or not its delivery succeeded; kept a day.
 */
@Table({
  tableName: 'actor_sign_in_requests',
  indexes: [
    {
      name: 'actor_sign_in_requests_project_id_email_requested_at_idx',
      fields: ['project_id', 'email', 'requested_at'],
    },
    {
      name: 'actor_sign_in_requests_project_id_requested_at_idx',
      fields: ['project_id', 'requested_at'],
    },
  ],
  timestamps: false,
})
export class ActorSignInRequest extends Model {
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

  @Column({ type: DataType.DATE, allowNull: false })
  declare requestedAt: Date;

  /** Why the delivery failed, as a stored error; never the code. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare deliveryError: object | null;
}
