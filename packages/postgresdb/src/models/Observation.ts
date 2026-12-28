import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  HasOne,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { applyRowInvariants } from '../rowInvariants';
import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { ObservationStream } from './ObservationStream';
import { Project } from './Project';

/**
 * What somebody measured, as they said it. Never edited: a correction is
 * another observation, and a withdrawal is one that names what it withdraws.
 */
@Table({
  tableName: 'observations',
  timestamps: false,
  indexes: [
    {
      name: 'observations_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'observations_project_id_recorded_at_public_id_idx',
      fields: ['project_id', 'recorded_at', 'public_id'],
    },
    {
      name: 'observations_stream_id_recorded_at_public_id_idx',
      fields: ['stream_id', 'recorded_at', 'public_id'],
    },
    {
      name: 'observations_stream_id_stream_seq_unique',
      unique: true,
      fields: ['stream_id', 'stream_seq'],
    },
    {
      name: 'observations_stream_id_revision_stream_seq_idx',
      fields: ['stream_id', 'revision', 'stream_seq'],
    },
    {
      name: 'observations_withdraws_id_unique',
      unique: true,
      fields: ['withdraws_id'],
    },
    {
      name: 'observations_project_id_observer_idempotency_key_unique',
      unique: true,
      fields: ['project_id', 'observer_identity', 'idempotency_key'],
    },
  ],
  hooks: {
    beforeValidate: (instance: Observation) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.observation);
      }
    },
    afterSync: async () => {
      await applyRowInvariants(Observation);
    },
  },
})
export class Observation extends Model {
  /** Observations only accumulate. BIGINT reads back as a string. */
  @Column({ type: DataType.BIGINT, primaryKey: true, autoIncrement: true })
  declare id: string;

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
    return ObservationStream;
  })
  @Column({ type: DataType.BIGINT, allowNull: false })
  declare streamId: string;

  @BelongsTo(
    () => {
      return ObservationStream;
    },
    { onDelete: 'NO ACTION' }
  )
  declare stream: ObservationStream;

  @Column({ type: DataType.INTEGER, allowNull: false })
  declare streamSeq: number;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare revision: string | null;

  /** `null` is a confirmed absence, or a value erased: `contentRedactedAt`. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare value: unknown;

  @Column({ type: DataType.STRING(32), allowNull: true })
  declare valueSalt: string | null;

  @Column({ type: DataType.STRING(80), allowNull: false })
  declare valueCommitment: string;

  /** When the source measured it, by the source's clock. */
  @Column({ type: DataType.DATE, allowNull: false })
  declare observedAt: Date;

  /** By the database's clock. */
  @Column({ type: DataType.DATE, allowNull: false })
  declare recordedAt: Date;

  @Column({ type: DataType.DATE, allowNull: true })
  declare validUntil: Date | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare causation: string | null;

  @ForeignKey(() => {
    return Observation;
  })
  @Column({ type: DataType.BIGINT, allowNull: true })
  declare withdrawsId: string | null;

  @BelongsTo(
    () => {
      return Observation;
    },
    { foreignKey: 'withdrawsId', onDelete: 'NO ACTION' }
  )
  declare withdraws: Observation | null;

  @HasOne(
    () => {
      return Observation;
    },
    { foreignKey: 'withdrawsId', as: 'withdrawnBy', constraints: false }
  )
  declare withdrawnBy: Observation | null;

  /** The kind of credential, as a principal has it: `user`, `api_key`. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare observerType: string | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare observerId: string | null;

  /** What is behind the credential: `human`, `agent` or `service`. */
  @Column({ type: DataType.STRING(16), allowNull: false })
  declare observerKind: string;

  /** Who that is, whichever credential they used. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare observerIdentity: string | null;

  @Column({ type: DataType.STRING(32), allowNull: true })
  declare observerSalt: string | null;

  @Column({ type: DataType.STRING(80), allowNull: false })
  declare observerCommitment: string;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare idempotencyKey: string | null;

  @Column({ type: DataType.STRING(80), allowNull: false })
  declare requestDigest: string;

  /** Set once the content of the row is erased. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare contentRedactedAt: Date | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare contentRedactedByPrincipalType: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  declare contentRedactedByPrincipalId: string | null;

  /** Whom that principal acted for: an IAM token's or `On-Behalf-Of` principal. */
  @Column({ type: DataType.STRING(255), allowNull: true })
  declare contentRedactedByActsForType: string | null;

  @Column({ type: DataType.STRING(255), allowNull: true })
  declare contentRedactedByActsForId: string | null;
}
