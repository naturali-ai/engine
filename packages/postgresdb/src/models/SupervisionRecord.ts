import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Sequelize,
  Table,
} from '@ttoss/postgresdb';

import { NAMES_IN } from '../namesIn';
import { applyRowInvariants, CANONICAL_TIME } from '../rowInvariants';
import { SCHEMA_SYNC_OPTIONS } from '../schemaSync';
import { Project } from './Project';
import { Supervision } from './Supervision';

/**
 * One decision. `record` is the document the core wrote, which commits to the
 * content beside it. `stops_seen` is committed to by neither.
 */
@Table({
  tableName: 'supervision_records',
  timestamps: false,
  indexes: [
    {
      name: 'supervision_records_supervision_id_event_id_unique',
      unique: true,
      fields: ['supervision_id', 'event_id'],
    },
    { name: 'supervision_records_project_id_idx', fields: ['project_id'] },
    {
      // Of who sent an event: the clock sends most, and is nobody.
      name: 'supervision_records_principal_names_idx',
      using: 'gin',
      fields: [Sequelize.literal('names_in(principal)')],
      where: Sequelize.literal("(principal ->> 'type') <> 'system'"),
    },
  ],
  hooks: {
    beforeSync: async (options) => {
      await SupervisionRecord.sequelize!.query(CANONICAL_TIME + NAMES_IN);
      // Postgres refuses to alter `record`, which a generated column reads.
      if (options.alter) options.alter = SCHEMA_SYNC_OPTIONS.alter;
    },
    afterSync: async () => {
      await applyRowInvariants(SupervisionRecord);
    },
  },
})
export class SupervisionRecord extends Model {
  @ForeignKey(() => {
    return Supervision;
  })
  @Column({ type: DataType.INTEGER, allowNull: false, primaryKey: true })
  declare supervisionId: number;

  @BelongsTo(
    () => {
      return Supervision;
    },
    { onDelete: 'NO ACTION' }
  )
  declare supervision: Supervision;

  @Column({ type: DataType.INTEGER, allowNull: false, primaryKey: true })
  declare generation: number;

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

  /** `null` for the clock, and once erased, as each content here. */
  @Column({ type: DataType.TEXT, allowNull: true })
  declare eventId: string | null;

  @Column({ type: DataType.JSONB, allowNull: false })
  declare record: object;

  /** Of the decision. Postgres takes it from `record`, and nobody writes it. */
  @Column({
    type: `TIMESTAMPTZ GENERATED ALWAYS AS (canonical_time(record->>'evaluated_at')) STORED NOT NULL`,
  })
  declare readonly evaluatedAt: Date;

  @Column({ type: DataType.JSON, allowNull: true })
  declare input: unknown;

  @Column({ type: DataType.JSON, allowNull: true })
  declare principal: object | null;

  @Column({ type: DataType.JSON, allowNull: true })
  declare action: object | null;

  /** After this record. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare memory: object | null;

  /** In hexadecimal, by the content each one hides. */
  @Column({ type: DataType.JSON, allowNull: true })
  declare salts: Record<string, string> | null;

  /** How many stops the project had when this was decided. */
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare stopsSeen: number | null;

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
