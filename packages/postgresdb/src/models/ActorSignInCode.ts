import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { ActorAuthStaticCode } from './ActorAuthStaticCode';
import { Project } from './Project';

/**
 * A code an address may redeem once, by SHA-256: the plain code leaves the
 * server only in its delivery, or was the caller's own static code. Deleted
 * when spent, replaced by the address's next code of the same purpose,
 * destroyed after too many wrong guesses.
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

  /** `sign_in` signs the address in; `link` adds it to a signed-in actor. */
  @Column({
    type: DataType.STRING(16),
    allowNull: false,
    defaultValue: 'sign_in',
  })
  declare purpose: 'sign_in' | 'link';

  @Column({ type: DataType.STRING(64), allowNull: false })
  declare codeHash: string;

  /** Wrong guesses so far. */
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare attempts: number;

  @Column({ type: DataType.DATE, allowNull: false })
  declare expiresAt: Date;

  /** The static code this one was issued from; `null` for a delivered code. */
  @ForeignKey(() => {
    return ActorAuthStaticCode;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare staticCodeId: number | null;

  @BelongsTo(
    () => {
      return ActorAuthStaticCode;
    },
    { onDelete: 'SET NULL' }
  )
  declare staticCode: ActorAuthStaticCode | null;
}
