import './playbookCaseDecisionAnswers';

import createDebug from 'debug';

import { db } from '../db';
import { ownerActorWhere } from './actorOwnership';
import { type Page, paginatedList } from './pagination';
import { automationWhere, caseAutomation } from './playbookCaseAutomation';
import {
  announceDecisions,
  type CanAnswerDecision,
  cancelCaseDecisions,
  pendingCaseDecisions,
} from './playbookCaseDecisions';
import {
  mapPlaybookCaseNodes,
  readCaseSelection,
  type SelectPlaybookCaseNodes,
} from './playbookCaseNodes';
import {
  caseDefinition,
  caseIncludes,
  caseNodeStates,
  type PlaybookCaseRow,
  playbookCases,
} from './playbookCaseStore';
import {
  assertNoDependentCases,
  caseUpstreamIds,
} from './playbookCaseUpstreams';
import { playbookNodeRuns } from './playbookNodeRuns';
import { playbooks } from './playbooks';
import { registerResourceFieldMap } from './policyCompiler';
import { projectScopeWhere } from './projectScope';
import { rowSrn } from './srnNames';
import { applyFilterWhere } from './structuredFilter';
import { releaseSystemFiles } from './systemFileRelease';

export {
  appendEntries,
  assertCaseAcceptsWork,
  caseDefinition,
  caseNodeStates,
  caseSnapshot,
  caseStates,
  lockCase,
  type PlaybookCaseRow,
  playbookCases,
  type PlaybookEntryWrite,
  versionDefinition,
  withLockedCase,
} from './playbookCaseStore';

const log = createDebug('naturali-engine:playbookCases');

const caseIds = (row: PlaybookCaseRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({
      type: 'playbook_case',
      row,
      parent: { type: 'playbook', row: row.playbook },
    }),
    project_id: row.project.publicId,
    playbook_id: row.playbook.publicId,
  };
};

/** The whole case, or the part `select` picks from the read it answers. */
export const mapPlaybookCase = async (args: {
  row: PlaybookCaseRow;
  canAnswerDecision: CanAnswerDecision;
  select?: SelectPlaybookCaseNodes;
}) => {
  const { row, select } = args;
  const definition = await caseDefinition({ row });
  const { snapshot, views } = await caseNodeStates({
    caseDbId: row.id as number,
    definition,
  });

  return {
    ...caseIds(row),
    playbook_version: row.playbookVersion,
    subject: row.subject,
    actor_id: row.actor?.publicId ?? null,
    upstreams: (await caseUpstreamIds({ caseDbIds: [row.id as number] }))(
      row.id as number
    ),
    revision: row.revision,
    ...(await caseAutomation({ rows: [row] }))(row),
    upgrade_error: row.upgradeError ?? null,
    nodes: mapPlaybookCaseNodes({
      definition,
      snapshot,
      views,
      selection: select?.({ definition, snapshot, views }),
      runs: await playbookNodeRuns({ snapshot }),
      decisionOf: await pendingCaseDecisions({
        casePublicId: row.publicId,
        canAnswerDecision: args.canAnswerDecision,
      }),
    }),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export type MappedPlaybookCase = Awaited<ReturnType<typeof mapPlaybookCase>>;

/** A case outside a list: the listing carries no node states. */
const mapCaseSummary = (args: {
  row: PlaybookCaseRow;
  automation: Awaited<ReturnType<typeof caseAutomation>>;
  upstreams: Awaited<ReturnType<typeof caseUpstreamIds>>;
}) => {
  const { row, automation } = args;
  return {
    ...caseIds(row),
    playbook_version: row.playbookVersion,
    subject: row.subject,
    actor_id: row.actor?.publicId ?? null,
    upstreams: args.upstreams(row.id as number),
    revision: row.revision,
    ...automation(row),
    upgrade_error: row.upgradeError ?? null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

// A list spanning playbooks joins each case's playbook as `playbook`.
registerResourceFieldMap({
  resourceType: 'playbook_case',
  parentType: 'playbook',
  publicIdColumn: { column: 'publicId' },
  parentIdColumn: { column: 'publicId', alias: 'playbook' },
});

export const listPlaybookCases = async (args: {
  projectIds?: number[];
  playbookId?: string;
  /** The compiled read policy: only the cases evaluation allows. */
  policyWhere?: Record<string, unknown>;
  /** The served actor or the `?actor_id` pin (`caseListActor`). */
  actorId: string | undefined;
  subject?: string;
  automationStatuses?: Parameters<typeof automationWhere>[0];
  limit?: number;
  cursor?: string;
}): Promise<Page<ReturnType<typeof mapCaseSummary>>> => {
  log('listPlaybookCases: projectIds=%o', args.projectIds);
  const where: Record<string | symbol, unknown> = automationWhere(
    args.automationStatuses
  );
  Object.assign(where, projectScopeWhere({ projectIds: args.projectIds }));
  if (args.playbookId !== undefined) {
    const playbook = await playbooks.findByPublicId({
      projectIds: args.projectIds,
      id: args.playbookId,
    });
    // An unknown or unreachable playbook filters to nothing, never to all.
    where.playbookId = (playbook?.id as number | undefined) ?? -1;
  }
  Object.assign(where, await ownerActorWhere({ actorId: args.actorId }));
  if (args.subject !== undefined) where.subject = args.subject;
  if (args.policyWhere) {
    applyFilterWhere({ where, fragments: [args.policyWhere] });
  }

  const page = await paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      projectIds: args.projectIds,
      playbookId: args.playbookId,
      actorId: args.actorId,
      subject: args.subject,
      automationStatuses: args.automationStatuses,
    },
    where,
    order: [['createdAt', 'DESC']],
    model: db.PlaybookCase,
    query: ({ where: pageWhere, limit, order }) => {
      return db.PlaybookCase.findAll({
        where: pageWhere,
        include: caseIncludes(),
        order,
        limit,
      });
    },
    map: (row) => {
      return row as PlaybookCaseRow;
    },
  });
  const automation = await caseAutomation({ rows: page.data });
  const upstreams = await caseUpstreamIds({
    caseDbIds: page.data.map((row) => {
      return row.id as number;
    }),
  });
  return {
    ...page,
    data: page.data.map((row) => {
      return mapCaseSummary({ row, automation, upstreams });
    }),
  };
};

export const getPlaybookCase = async (args: {
  projectIds?: number[];
  id: string;
  /** Only these nodes, and of them only these inputs. */
  nodeIds?: string[];
  inputs?: string[];
  canAnswerDecision: CanAnswerDecision;
}): Promise<MappedPlaybookCase> => {
  log('getPlaybookCase: id=%s nodes=%o', args.id, args.nodeIds);
  const select = readCaseSelection(args);
  return mapPlaybookCase({
    row: await playbookCases.getByPublicId(args),
    canAnswerDecision: args.canAnswerDecision,
    select,
  });
};

/**
 * A case's pinned fields, as `rest/v1/resourcePins.ts` compares them to the
 * call's pins; null when no such case.
 */
export const findCasePinnedFields = async (args: {
  id: string;
}): Promise<{ actor_id: string | null; playbook_id: string } | null> => {
  log('findCasePinnedFields: id=%s', args.id);
  const row = await playbookCases.findByPublicId({ id: args.id });
  if (!row) return null;
  return {
    actor_id: row.actor?.publicId ?? null,
    playbook_id: row.playbook.publicId,
  };
};

/** The public id of the playbook a case runs; null when no such case. */
export const findCasePlaybookId = async (args: {
  id: string;
}): Promise<string | null> => {
  log('findCasePlaybookId: id=%s', args.id);
  const row = await playbookCases.findByPublicId({ id: args.id });
  return row?.playbook.publicId ?? null;
};

export const deletePlaybookCase = async (args: {
  projectIds?: number[];
  id: string;
}): Promise<void> => {
  log('deletePlaybookCase: id=%s', args.id);
  const row = await playbookCases.getByPublicId(args);
  await assertNoDependentCases({
    caseDbId: row.id as number,
    publicId: row.publicId,
  });
  // Entries, exports and the case's own bindings cascade with the case.
  const { cancelled, release } = await db.sequelize.transaction(
    async (transaction) => {
      await row.destroy({ transaction });
      return {
        cancelled: await cancelCaseDecisions({
          casePublicId: row.publicId,
          transaction,
        }),
        release: await releaseSystemFiles({
          module: 'playbooks',
          args: { projectId: row.projectId, casePublicId: row.publicId },
          transaction,
        }),
      };
    }
  );
  await announceDecisions({ decisionDbIds: cancelled });
  await release();
};
