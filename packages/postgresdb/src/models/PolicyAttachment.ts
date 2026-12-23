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
 * The policies a resource of a front end acts under, one the server keeps no
 * other row of. Internal: named by the resource, never by an id of its own.
 */
@Table({
  tableName: 'policy_attachments',
  indexes: [
    {
      name: 'policy_attachments_resource_unique',
      unique: true,
      fields: ['resource'],
    },
  ],
})
export class PolicyAttachment extends Model {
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

  /** The resource's SRN, which names its project, type and id. */
  @Column({ type: DataType.STRING(1024), allowNull: false })
  declare resource: string;

  // Public ids of the policies the resource acts under; queried by policy.
  @Column({ type: DataType.JSONB, allowNull: false, defaultValue: [] })
  declare policyIds: string[];

  @Column({ type: DataType.DATE })
  declare createdAt: Date;

  @Column({ type: DataType.DATE })
  declare updatedAt: Date;
}
