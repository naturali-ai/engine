import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import type { ApprovalSourceType } from './decisionApprovals';
import { projectResourceSrn } from './srnNames';

const log = createDebug('naturali-engine:decisions');

/**
 * The SRN of the work an engine-opened decision holds: what a decision's
 * `source.resource` shows and what `deciders:Source` carries, so a policy
 * narrows answering by the producer's own names.
 */

type SourceParent = { type: string; id: string };

type Lookup = { projectId: number; id: string; transaction?: Transaction };

/** The parent a source sits under; `undefined` for none, `null` once it is gone. */
type ParentOf = (args: Lookup) => Promise<SourceParent | undefined | null>;

const SOURCE_PARENTS: Record<ApprovalSourceType, ParentOf> = {
  generation: async () => {
    return undefined;
  },
  orchestration_run: async ({ projectId, id, transaction }) => {
    const run = await db.OrchestrationRun.findOne({
      where: { publicId: id, projectId },
      transaction,
      attributes: ['id'],
      include: [
        {
          model: db.Orchestration,
          as: 'orchestration',
          attributes: ['publicId'],
        },
      ],
    });
    return run && { type: 'orchestration', id: run.orchestration.publicId };
  },
  task: async ({ projectId, id, transaction }) => {
    const task = await db.Task.findOne({
      where: { publicId: id, projectId },
      transaction,
      attributes: ['id'],
      include: [
        { model: db.Workflow, as: 'workflow', attributes: ['publicId'] },
      ],
    });
    return task && { type: 'workflow', id: task.workflow.publicId };
  },
  playbook_case: async ({ projectId, id, transaction }) => {
    const playbookCase = await db.PlaybookCase.findOne({
      where: { publicId: id, projectId },
      transaction,
      attributes: ['id'],
      include: [
        { model: db.Playbook, as: 'playbook', attributes: ['publicId'] },
      ],
    });
    return (
      playbookCase && { type: 'playbook', id: playbookCase.playbook.publicId }
    );
  },
};

const isSourceType = (type: string): type is ApprovalSourceType => {
  return Object.hasOwn(SOURCE_PARENTS, type);
};

/** What a decision row names of its source. */
export type DecisionSourceRow = {
  projectId: number;
  project: { publicId: string };
  sourceType: string | null;
  sourceId: string | null;
};

/** The source's SRN; `null` for no source, an unknown type or work since deleted. */
export const decisionSourceResource = async (
  row: DecisionSourceRow,
  options?: { transaction?: Transaction }
): Promise<string | null> => {
  const { sourceType, sourceId } = row;
  if (!sourceType || !sourceId || !isSourceType(sourceType)) return null;
  const parent = await SOURCE_PARENTS[sourceType]({
    projectId: row.projectId,
    id: sourceId,
    transaction: options?.transaction,
  });
  if (parent === null) {
    log('decisionSourceResource: gone %s:%s', sourceType, sourceId);
    return null;
  }
  return projectResourceSrn({
    type: sourceType,
    id: sourceId,
    projectId: row.project.publicId,
    parent,
  });
};
