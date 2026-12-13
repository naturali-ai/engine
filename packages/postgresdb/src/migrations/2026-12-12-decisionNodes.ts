import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { generatePublicId } from '../utils/publicId';
import {
  humanQuestion,
  LONGEST_EXPIRY_SECONDS,
  rewriteGraph,
} from './decisionNodeRewrite';
import {
  type PendingGrant,
  pendingGrantRewrites,
  writeGrantRewrites,
} from './grantColumns';
import { rewriteHumanInputGrants } from './humanInputGrantRewrite';

/**
 * An orchestration waits on an answer through one node type, `decision`.
 *
 * - Every stored graph and archived version has its `human`, `webhook` and
 *   `approval` nodes rewritten into `decision` nodes (`decisionNodeRewrite.ts`).
 * - A run parked on a `human` or `webhook` node waits on a pending decision
 *   holding the node's question, sourced on the run; a run parked on an approval waits on
 *   the decision it already holds, under `required_action.type` `decision`.
 * - Every stored statement granting `orchestrations:SubmitHumanInput` grants
 *   `deciders:AnswerDecision` on the decisions a run waits on instead.
 */

const REPLACED = `('human', 'webhook', 'approval')`;

const HUMAN_INPUT = 'human_input';

const WEBHOOK_RECEIVE = 'webhook_receive';

const APPROVAL = 'approval';

type GraphRow = { id: number; nodes: string; output_mapping: string | null };

type VersionRow = { id: number; config: string };

type RunRow = {
  id: number;
  public_id: string;
  project_id: number;
  required_action: string;
  node: string | null;
};

const ifTable = async (
  context: MigrationContext,
  table: string,
  read: () => Promise<number>
): Promise<number> => {
  return (await context.tableExists({ table })) ? read() : 0;
};

const graphRows = (context: MigrationContext) => {
  return context.select<GraphRow>({
    sql: `SELECT id, nodes::text AS nodes, output_mapping::text AS output_mapping
            FROM orchestrations o
           WHERE EXISTS (SELECT 1 FROM json_array_elements(o.nodes) n
                          WHERE n->>'type' IN ${REPLACED})
           ORDER BY id`,
  });
};

const versionRows = (context: MigrationContext) => {
  return context.select<VersionRow>({
    sql: `SELECT id, config::text AS config FROM orchestration_versions v
           WHERE json_typeof(v.config->'nodes') = 'array'
             AND EXISTS (SELECT 1 FROM json_array_elements(v.config->'nodes') n
                          WHERE n->>'type' IN ${REPLACED})
           ORDER BY id`,
  });
};

const PARKED_WHERE = `r.status::text = 'awaiting_input'
  AND r.required_action->>'type' IN ('${HUMAN_INPUT}', '${WEBHOOK_RECEIVE}', '${APPROVAL}')`;

const parkedRuns = (context: MigrationContext) => {
  return context.select<RunRow>({
    sql: `SELECT r.id, r.public_id, r.project_id,
                 r.required_action::text AS required_action,
                 (SELECT n::text FROM orchestration_versions v,
                         json_array_elements(v.config->'nodes') n
                   WHERE v.orchestration_id = r.orchestration_id
                     AND v.version = r.orchestration_version
                     AND n->>'id' = r.required_action->>'nodeId'
                   LIMIT 1) AS node
            FROM orchestration_runs r WHERE ${PARKED_WHERE} ORDER BY r.id`,
  });
};

const pendingGrants = (context: MigrationContext): Promise<PendingGrant[]> => {
  return pendingGrantRewrites({
    context,
    needle: 'orchestrations:',
    rewrite: rewriteHumanInputGrants,
  });
};

/** Writes `rows` as `{ id, ...columns }` JSON values onto `table`, at once. */
const updateJsonColumns = async (args: {
  context: MigrationContext;
  table: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
}): Promise<void> => {
  if (args.rows.length === 0) return;
  const sets = args.columns.map((column) => {
    return `${column} = NULLIF(i.v->>'${column}', 'null')::json`;
  });
  await args.context.run({
    sql: `UPDATE ${args.table} t SET ${sets.join(', ')}
            FROM (SELECT (e->>'id')::int AS id, e AS v
                    FROM jsonb_array_elements($1::jsonb) e) i
           WHERE t.id = i.id`,
    values: [
      JSON.stringify(
        args.rows.map((row) => {
          return Object.fromEntries(
            Object.entries(row).map(([key, value]) => {
              return [key, key === 'id' ? value : JSON.stringify(value)];
            })
          );
        })
      ),
    ],
  });
};

const rewriteGraphs = async (context: MigrationContext): Promise<void> => {
  const rows = await graphRows(context);
  context.say(`rewriting ${rows.length} orchestrations`);
  await updateJsonColumns({
    context,
    table: 'orchestrations',
    columns: ['nodes', 'output_mapping'],
    rows: rows.map((row) => {
      const graph = rewriteGraph({
        nodes: JSON.parse(row.nodes) as unknown[],
        outputMapping: row.output_mapping
          ? JSON.parse(row.output_mapping)
          : null,
        casing: 'camel',
      });
      return {
        id: row.id,
        nodes: graph.nodes,
        output_mapping: graph.outputMapping,
      };
    }),
  });
};

const rewriteVersions = async (context: MigrationContext): Promise<void> => {
  const rows = await versionRows(context);
  context.say(`rewriting ${rows.length} orchestration versions`);
  await updateJsonColumns({
    context,
    table: 'orchestration_versions',
    columns: ['config'],
    rows: rows.map((row) => {
      const config = JSON.parse(row.config) as Record<string, unknown>;
      const graph = rewriteGraph({
        nodes: config.nodes as unknown[],
        outputMapping: config.output_mapping ?? null,
        casing: 'snake',
      });
      return {
        id: row.id,
        config: {
          ...config,
          nodes: graph.nodes,
          ...('output_mapping' in config
            ? { output_mapping: graph.outputMapping }
            : {}),
        },
      };
    }),
  });
};

/** The questions a carried wait asks: its rewritten node's, else its prompt's. */
const questionsOf = (row: RunRow, action: Record<string, unknown>) => {
  const node = row.node
    ? (JSON.parse(row.node) as Record<string, unknown>)
    : {};
  return Array.isArray(node.questions)
    ? node.questions
    : [humanQuestion({ prompt: action.prompt, schema: null })];
};

const carryRuns = async (context: MigrationContext): Promise<void> => {
  const rows = await parkedRuns(context);
  context.say(`carrying ${rows.length} parked runs onto decisions`);
  if (rows.length === 0) return;
  const expiresAt = new Date(Date.now() + LONGEST_EXPIRY_SECONDS * 1000);
  const carried = rows.map((row) => {
    const action = JSON.parse(row.required_action) as Record<string, unknown>;
    const nodeId = String(action.nodeId);
    if (action.type === APPROVAL) {
      return {
        id: row.id,
        decision: null,
        action: {
          type: 'decision',
          nodeId,
          decisionId: action.approvalId,
          expiresAt: action.expiresAt,
        },
      };
    }
    const decisionId = generatePublicId('dec_');
    return {
      id: row.id,
      decision: {
        public_id: decisionId,
        project_id: row.project_id,
        questions: JSON.stringify(questionsOf(row, action)),
        input: JSON.stringify(action.context ?? {}),
        source_id: row.public_id,
        source_node: nodeId,
      },
      action: {
        type: 'decision',
        nodeId,
        decisionId,
        expiresAt: expiresAt.toISOString(),
      },
    };
  });
  // One statement: a run never waits on a decision that was not written.
  await context.run({
    sql: `WITH input AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb)
          AS x(id int, action text, decision jsonb)
      ), opened AS (
        INSERT INTO decisions (public_id, project_id, questions, status,
          answerer_type, expires_at, input, source_type, source_id,
          source_node, created_at, updated_at)
        SELECT i.decision->>'public_id', (i.decision->>'project_id')::int,
               (i.decision->>'questions')::json, 'pending', 'person', $2,
               (i.decision->>'input')::json, 'orchestration_run',
               i.decision->>'source_id', i.decision->>'source_node',
               now(), now()
          FROM input i WHERE i.decision IS NOT NULL RETURNING 1
      )
      UPDATE orchestration_runs r SET required_action = i.action::json
        FROM input i WHERE r.id = i.id`,
    values: [
      JSON.stringify(
        carried.map((entry) => {
          return {
            id: entry.id,
            action: JSON.stringify(entry.action),
            decision: entry.decision,
          };
        })
      ),
      expiresAt,
    ],
  });
};

const pendingCount = async (context: MigrationContext): Promise<number> => {
  const graphs = await ifTable(context, 'orchestrations', async () => {
    return (await graphRows(context)).length;
  });
  const versions = await ifTable(
    context,
    'orchestration_versions',
    async () => {
      return (await versionRows(context)).length;
    }
  );
  const runs = await ifTable(context, 'orchestration_runs', () => {
    return context.countOf({
      sql: `SELECT count(*) FROM orchestration_runs r WHERE ${PARKED_WHERE}`,
    });
  });
  return graphs + versions + runs + (await pendingGrants(context)).length;
};

export const decisionNodes = defineMigration({
  name: '2026-12-12-decision-nodes',
  description:
    'Orchestration human, webhook and approval nodes become decision nodes; runs parked on them wait on decisions, and SubmitHumanInput grants become AnswerDecision grants.',
  isApplied: async (context) => {
    return (await pendingCount(context)) === 0;
  },
  up: async (context) => {
    if (await context.tableExists({ table: 'orchestrations' })) {
      await rewriteGraphs(context);
    }
    if (await context.tableExists({ table: 'orchestration_versions' })) {
      await rewriteVersions(context);
    }
    if (await context.tableExists({ table: 'orchestration_runs' })) {
      await carryRuns(context);
    }
    const grants = await pendingGrants(context);
    context.say(`rewriting SubmitHumanInput grants in ${grants.length} rows`);
    await writeGrantRewrites({ context, pending: grants });
  },
});
