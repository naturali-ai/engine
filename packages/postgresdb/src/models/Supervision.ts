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

import { NAMES_IN } from '../namesIn';
import { applyRowInvariants } from '../rowInvariants';
import { generatePublicId, PUBLIC_ID_PREFIXES } from '../utils/publicId';
import { Project } from './Project';
import { SupervisionKindVersion } from './SupervisionKindVersion';

/**
 * One supervised subject. Its creator says what it is, its genesis and its
 * first memory; the database keeps the rest, first at rest and then as each
 * record says.
 */
@Table({
  tableName: 'supervisions',
  timestamps: false,
  indexes: [
    {
      name: 'supervisions_public_id_unique',
      unique: true,
      fields: ['public_id'],
    },
    {
      name: 'supervisions_project_id_kind_key_subject_unique',
      unique: true,
      fields: ['project_id', 'kind_key', 'subject'],
      where: { closed_at: null },
    },
    {
      name: 'supervisions_project_id_created_at_public_id_idx',
      fields: ['project_id', 'created_at', 'public_id'],
    },
    {
      name: 'supervisions_project_id_subject_idx',
      fields: ['project_id', 'subject'],
    },
    {
      name: 'supervisions_names_idx',
      using: 'gin',
      fields: [Sequelize.literal('((names_in(config) || names_in(creator)))')],
    },
    { name: 'supervisions_kind_version_id_idx', fields: ['kind_version_id'] },
    {
      name: 'supervisions_next_wake_at_idx',
      fields: ['next_wake_at'],
      where: { closed_at: null },
    },
    {
      name: 'supervisions_project_id_held_idx',
      fields: ['project_id'],
      where: { held: true, closed_at: null },
    },
    {
      name: 'supervisions_project_id_action_until_idx',
      fields: ['project_id', 'action_until'],
      where: { action_until: { [Op.ne]: null } },
    },
    {
      name: 'supervisions_project_id_needs_person_idx',
      fields: ['project_id'],
      where: {
        [Op.or]: [
          { review_generation: { [Op.ne]: null } },
          { stuck_generation: { [Op.ne]: null } },
        ],
      },
    },
  ],
  hooks: {
    beforeValidate: (instance: Supervision) => {
      if (!instance.publicId) {
        instance.publicId = generatePublicId(PUBLIC_ID_PREFIXES.supervision);
      }
    },
    beforeSync: async () => {
      await Supervision.sequelize!.query(NAMES_IN);
    },
    afterSync: async () => {
      await applyRowInvariants(Supervision);
    },
  },
})
export class Supervision extends Model {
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
    return SupervisionKindVersion;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare kindVersionId: number;

  @BelongsTo(
    () => {
      return SupervisionKindVersion;
    },
    { onDelete: 'NO ACTION' }
  )
  declare kind: SupervisionKindVersion;

  /** The kind's own, here for the one open supervision per kind and subject. */
  @Column({ type: DataType.STRING(64), allowNull: false })
  declare kindKey: string;

  /** A code of this row alone once no record keeps its content. */
  @Column({ type: DataType.TEXT, allowNull: false })
  declare subject: string;

  /** Null once erased, as each content here. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare config: object | null;

  @Column({ type: DataType.STRING(32), allowNull: true })
  declare configSalt: string | null;

  @Column({ type: DataType.STRING(80), allowNull: false })
  declare configDigest: string;

  /** Who opened it, whom its genesis commits to. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare creator: object | null;

  @Column({ type: DataType.STRING(32), allowNull: true })
  declare creatorSalt: string | null;

  /** `{ kind, commitment }`, as the genesis has it. The previous release writes none. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare creatorCommitment: object | null;

  @Column({ type: DataType.DATE, allowNull: false })
  declare createdAt: Date;

  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare generation: number;

  /** The digest of the last record, or the genesis. */
  @Column({ type: DataType.STRING(80), allowNull: false })
  declare head: string;

  @Column({ type: DataType.JSON, allowNull: true })
  declare memory: object | null;

  /** Starts as `createdAt`. Time never goes back in a supervision. */
  @Column({
    type: DataType.DATE,
    allowNull: false,
    defaultValue: DataType.NOW,
  })
  declare lastEvaluatedAt: Date;

  /** What the last record decided; `null` before the first. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare status: string | null;

  /** The last record that changed the memory, its state included. */
  @Column({ type: DataType.INTEGER, allowNull: false, defaultValue: 0 })
  declare changedGeneration: number;

  @Column({ type: DataType.INTEGER, allowNull: true })
  declare lastActionGeneration: number | null;

  @Column({ type: DataType.INTEGER, allowNull: true })
  declare lastSettleGeneration: number | null;

  /** `null` once the state the last action led to is left. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare actionUntil: Date | null;

  /** The record that led to the state that calls a person, while in it. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare reviewGeneration: number | null;

  /** The first of the clock records in a row that could decide nothing. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare stuckGeneration: number | null;

  /** The last clock record was held, by a stop or by the project's pause. */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: false })
  declare held: boolean;

  /** Starts as `createdAt`. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare nextWakeAt: Date | null;

  /** What the last clock record had seen, by stream. */
  @Column({ type: DataType.JSONB, allowNull: false, defaultValue: {} })
  declare seenByClock: Record<string, number>;

  @Column({ type: DataType.DATE, allowNull: true })
  declare closedAt: Date | null;

  /** The sweep's own, and the only column written without a record. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare wakeAttemptedAt: Date | null;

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
