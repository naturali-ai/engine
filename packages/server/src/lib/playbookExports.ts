import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import type { OnBehalfOf } from './onBehalfOf';
import { paginatedList } from './pagination';
import {
  assertCaseAcceptsWork,
  caseDefinition,
  caseNodeStates,
  type PlaybookCaseRow,
  playbookCases,
  withLockedCase,
} from './playbookCases';
import { waitUntil } from './playbookCaseWait';
import type {
  PlaybookDefinition,
  PlaybookNode,
  PlaybookTransformation,
} from './playbookDefinition';
import { readCaseNode } from './playbookExecutions';
import { resolveRunAs } from './playbookExecutionWork';
import { enqueueExport, exportsPending } from './playbookQueues';
import type { PlaybookCaseSnapshot, PlaybookNodeView } from './playbookState';
import { kickPlaybookWorker } from './playbookWorker';
import {
  createdByColumns,
  type RequestPrincipal,
  servedPrincipal,
} from './principals';
import { assertProjectAcceptsWork } from './projectPause';

const log = createDebug('naturali-engine:playbookExports');

type ExportRow = InstanceType<(typeof db)['PlaybookExport']> & {
  file?: { publicId: string } | null;
};

/** Each node's output revision while the node is `done`. */
const currentRevisions = (args: {
  snapshot: PlaybookCaseSnapshot;
  views: Map<string, PlaybookNodeView>;
}): Map<string, number> => {
  const current = new Map<string, number>();
  for (const [key, view] of args.views) {
    const output = args.snapshot[key]?.output;
    if (view.state === 'done' && output) current.set(key, output.revision);
  }
  return current;
};

const caseCurrentRevisions = async (row: PlaybookCaseRow) => {
  return currentRevisions(
    await caseNodeStates({
      caseDbId: row.id as number,
      definition: await caseDefinition({ row }),
    })
  );
};

const mapPlaybookExport = (args: {
  row: ExportRow;
  casePublicId: string;
  current: Map<string, number>;
}) => {
  const { row } = args;
  return {
    id: row.publicId,
    case_id: args.casePublicId,
    node_id: row.node,
    revision: row.revision,
    playbook_version: row.playbookVersion,
    transformation: row.transformation,
    format: row.format,
    tool_id: row.toolId,
    status: row.status,
    stale: args.current.get(row.node) !== row.revision,
    file_id: row.file?.publicId ?? null,
    error: row.error,
    ...servedPrincipal({
      row,
      prefix: 'createdBy',
      wire: 'created_by_',
    }),
    on_behalf_of: row.onBehalfOf ?? null,
    created_at: row.createdAt,
    finished_at: row.finishedAt,
  };
};

const EXPORT_INCLUDES = () => {
  return [{ model: db.File, as: 'file', attributes: ['publicId'] }];
};

/** The transformations a call names, or every one the node declares. */
const selectTransformations = (args: {
  node: PlaybookNode;
  names: unknown;
}): PlaybookTransformation[] => {
  const declared = args.node.transformations ?? [];
  if (declared.length === 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `Node '${args.node.id}' declares no transformations.`,
      { node_id: args.node.id }
    );
  }
  if (args.names === undefined) return declared;
  const names = Array.isArray(args.names) ? args.names : [];
  const selected = declared.filter((transformation) => {
    return names.includes(transformation.name);
  });
  const unknown = names.filter((name) => {
    return !declared.some((transformation) => {
      return transformation.name === name;
    });
  });
  if (selected.length === 0 || unknown.length > 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `transformations must name one or more of node '${args.node.id}''s transformations.`,
      {
        unknown,
        declared: declared.map((transformation) => {
          return transformation.name;
        }),
      }
    );
  }
  return selected;
};

/** The revision exported: the one named, or the latest of a `done` node. */
const resolveRevision = async (args: {
  row: PlaybookCaseRow;
  definition: PlaybookDefinition;
  node: PlaybookNode;
  revision: unknown;
  transaction: Transaction;
}): Promise<number> => {
  const { row, node, transaction } = args;
  if (args.revision === undefined) {
    const states = await caseNodeStates({
      caseDbId: row.id as number,
      definition: args.definition,
      transaction,
    });
    const latest = currentRevisions(states).get(node.id);
    if (latest === undefined) {
      throw new DomainError(
        'PLAYBOOK_NODE_NOT_EXPORTABLE',
        `Node '${node.id}' has no current output to export.`,
        { node_id: node.id, state: states.views.get(node.id)!.state }
      );
    }
    return latest;
  }
  const entry = Number.isInteger(args.revision)
    ? await db.PlaybookEntry.findOne({
        where: {
          caseId: row.id as number,
          node: node.id,
          revision: args.revision as number,
          kind: ['output', 'confirmation'],
        },
        attributes: ['revision'],
        transaction,
      })
    : null;
  if (!entry) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `revision must name an output of node '${node.id}'.`,
      { node_id: node.id, revision: args.revision }
    );
  }
  return entry.revision;
};

/** Records and queues one `running` export per transformation, under the case's lock. */
const recordExports = (args: {
  row: PlaybookCaseRow;
  definition: PlaybookDefinition;
  node: PlaybookNode;
  transformations: PlaybookTransformation[];
  revision: unknown;
  createdBy: RequestPrincipal | null;
  onBehalfOf: OnBehalfOf | null;
}) => {
  const { row, node } = args;
  return withLockedCase({
    row,
    work: async ({ locked, transaction }) => {
      assertCaseAcceptsWork({ locked, publicId: row.publicId });
      const revision = await resolveRevision({ ...args, transaction });
      const rows = [];
      for (const transformation of args.transformations) {
        rows.push(
          await db.PlaybookExport.create(
            {
              caseId: row.id as number,
              node: node.id,
              revision,
              playbookVersion: row.playbookVersion,
              transformation: transformation.name,
              format: transformation.format,
              toolId: transformation.tool,
              status: 'running',
              ...createdByColumns(args.createdBy),
              onBehalfOf: args.onBehalfOf,
            },
            { transaction }
          )
        );
      }
      for (const exported of rows) {
        await enqueueExport({
          exportId: exported.id as number,
          caseDbId: row.id as number,
          transaction,
        });
      }
      return rows;
    },
  });
};

const readExports = async (args: {
  row: PlaybookCaseRow;
  created: Array<{ id?: unknown }>;
}) => {
  const current = await caseCurrentRevisions(args.row);
  const rows = await db.PlaybookExport.findAll({
    where: {
      id: args.created.map((exported) => {
        return exported.id as number;
      }),
    },
    include: EXPORT_INCLUDES(),
    order: [['id', 'ASC']],
  });
  return {
    data: rows.map((exported) => {
      return mapPlaybookExport({
        row: exported as ExportRow,
        casePublicId: args.row.publicId,
        current,
      });
    }),
  };
};

/**
 * Renders one revision of a final node with each transformation named, one
 * export per transformation. Everything a refusal depends on — the node, the
 * revision, the author and the author's permission to call each tool — is
 * checked before any export is recorded.
 */
export const exportPlaybookCaseNode = async (args: {
  projectIds?: number[];
  caseId: string;
  node: unknown;
  transformations: unknown;
  revision: unknown;
  wait: boolean;
  createdBy: RequestPrincipal | null;
  onBehalfOf: OnBehalfOf | null;
}) => {
  log('exportPlaybookCaseNode: case=%s node=%s', args.caseId, args.node);
  const row = await playbookCases.getByPublicId({
    projectIds: args.projectIds,
    id: args.caseId,
  });
  const definition = await caseDefinition({ row });
  const node = readCaseNode({ definition, node: args.node });
  const transformations = selectTransformations({
    node,
    names: args.transformations,
  });
  await assertProjectAcceptsWork({ projectId: row.projectId });
  // The worker resolves it again as it renders.
  await resolveRunAs({ row });

  const created = await recordExports({
    row,
    definition,
    node,
    transformations,
    revision: args.revision,
    createdBy: args.createdBy,
    onBehalfOf: args.onBehalfOf,
  });

  if (!args.wait) {
    // Read before the worker starts, so the answer is the one recorded.
    const answer = await readExports({ row, created });
    kickPlaybookWorker();
    return answer;
  }
  kickPlaybookWorker();
  const ids = created.map((exported) => {
    return exported.id as number;
  });
  await waitUntil({
    label: row.publicId,
    done: async () => {
      const rows = await db.PlaybookExport.findAll({
        where: { id: ids },
        attributes: ['status'],
      });
      const settled = rows.every((exported) => {
        return exported.status !== 'running';
      });
      if (!settled) return false;
      // A case deleted while rendering takes its exports: its worker still
      // deletes the file the render leaves.
      return (
        rows.length === ids.length ||
        !(await exportsPending({ caseDbId: row.id as number }))
      );
    },
  });
  return readExports({ row, created });
};

export const listPlaybookCaseExports = async (args: {
  projectIds?: number[];
  caseId: string;
  node?: string;
  transformation?: string;
  limit?: number;
  cursor?: string;
}) => {
  log('listPlaybookCaseExports: case=%s', args.caseId);
  const row = await playbookCases.getByPublicId({
    projectIds: args.projectIds,
    id: args.caseId,
  });
  const where: Record<string, unknown> = { caseId: row.id as number };
  if (args.node !== undefined) where.node = args.node;
  if (args.transformation !== undefined) {
    where.transformation = args.transformation;
  }
  const current = await caseCurrentRevisions(row);

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      projectIds: args.projectIds,
      caseId: args.caseId,
      node: args.node,
      transformation: args.transformation,
    },
    where,
    order: [['createdAt', 'DESC']],
    model: db.PlaybookExport,
    query: ({ where: pageWhere, limit, order }) => {
      return db.PlaybookExport.findAll({
        where: pageWhere,
        include: EXPORT_INCLUDES(),
        order,
        limit,
      });
    },
    map: (exported) => {
      return mapPlaybookExport({
        row: exported as ExportRow,
        casePublicId: row.publicId,
        current,
      });
    },
  });
};

export const getPlaybookCaseExport = async (args: {
  projectIds?: number[];
  caseId: string;
  id: string;
}) => {
  log('getPlaybookCaseExport: id=%s', args.id);
  const row = await playbookCases.getByPublicId({
    projectIds: args.projectIds,
    id: args.caseId,
  });
  const exported = await db.PlaybookExport.findOne({
    where: { publicId: args.id, caseId: row.id as number },
    include: EXPORT_INCLUDES(),
  });
  if (!exported) {
    throw notFound({ noun: 'Playbook export', id: args.id });
  }
  return mapPlaybookExport({
    row: exported as ExportRow,
    casePublicId: row.publicId,
    current: await caseCurrentRevisions(row),
  });
};
