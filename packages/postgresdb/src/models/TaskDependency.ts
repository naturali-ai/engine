import {
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  Model,
  Table,
} from '@ttoss/postgresdb';

import { Decision } from './Decision';
import { Task } from './Task';

/**
 * Exactly one of `dependsOnTask` and `dependsOnDecision` blocks `task`: the
 * task until it closes, the decision until it settles. The pair is the edge's
 * identity; `id` never leaves the server. Every end cascades: deleting it
 * removes the edge, which frees the dependent.
 */
@Table({
  tableName: 'task_dependencies',
  updatedAt: false,
  indexes: [
    {
      name: 'task_dependencies_edge_unique',
      unique: true,
      fields: ['task_id', 'depends_on_task_id'],
    },
    {
      name: 'task_dependencies_decision_edge_unique',
      unique: true,
      fields: ['task_id', 'depends_on_decision_id'],
    },
    // The reverse lookup: what a task holds.
    {
      name: 'task_dependencies_depends_on_task_id_idx',
      fields: ['depends_on_task_id'],
    },
    // What a settling decision frees.
    {
      name: 'task_dependencies_depends_on_decision_id_idx',
      fields: ['depends_on_decision_id'],
    },
  ],
})
export class TaskDependency extends Model {
  @ForeignKey(() => {
    return Task;
  })
  @Column({ type: DataType.INTEGER, allowNull: false })
  declare taskId: number;

  @BelongsTo(
    () => {
      return Task;
    },
    { foreignKey: 'taskId', onDelete: 'CASCADE' }
  )
  declare task: Task;

  @ForeignKey(() => {
    return Task;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare dependsOnTaskId: number | null;

  @BelongsTo(
    () => {
      return Task;
    },
    { foreignKey: 'dependsOnTaskId', onDelete: 'CASCADE' }
  )
  declare dependsOnTask: Task | null;

  @ForeignKey(() => {
    return Decision;
  })
  @Column({ type: DataType.INTEGER, allowNull: true })
  declare dependsOnDecisionId: number | null;

  @BelongsTo(
    () => {
      return Decision;
    },
    { foreignKey: 'dependsOnDecisionId', onDelete: 'CASCADE' }
  )
  declare dependsOnDecision: Decision | null;

  /** Caller-named; the tasks module attaches no meaning to it. */
  @Column({
    type: DataType.STRING(32),
    allowNull: false,
    defaultValue: 'default',
  })
  declare kind: string;

  @Column({ type: DataType.TEXT, allowNull: true })
  declare note: string | null;

  @Column({ type: DataType.STRING, allowNull: false })
  declare createdByPrincipalType: string;

  @Column({ type: DataType.STRING, allowNull: true })
  declare createdByPrincipalId: string | null;

  /** Whom that principal acted for: an IAM token's or `On-Behalf-Of` principal. */
  @Column({ type: DataType.STRING(255), allowNull: true })
  declare createdByActsForType: string | null;

  @Column({ type: DataType.STRING(255), allowNull: true })
  declare createdByActsForId: string | null;

  @Column({ type: DataType.DATE })
  declare createdAt: Date;
}
