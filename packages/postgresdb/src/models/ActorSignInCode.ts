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
 * An emailed sign-in code an address may redeem once, by SHA-256: the plain
 * code leaves the server only in its delivery. Deleted when spent, replaced
 * by the address's next code, destroyed after too many wrong guesses.
 */
@Table({
  tableName: 'actor_sign_in_codes',
  indexes: [
    {
      name: 'actor_sign_in_codes_project_id_email_idx',
      fields: ['project_id', 'email'],
    },
  ],
  updatedAt: false,
})
export class ActorSignInCode extends Model {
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

  /** Wrong guesses so far. */
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare attempts: number;

  @Column({ type: DataType.DATE, allowNull: false })
  declare expiresAt: Date;
}
