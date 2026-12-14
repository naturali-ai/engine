import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { updateJsonColumns } from './jsonColumnWrites';

/**
 * Only an `agent` node takes `prompt`: every stored graph and archived version
 * drops it from its other nodes. `prompt` is spelled the same in the camelCase
 * `orchestrations.nodes` and the snake_case `orchestration_versions.config`.
 */

const STRAY_PROMPT = `n->>'type' IS DISTINCT FROM 'agent' AND n->'prompt' IS NOT NULL`;

type GraphRow = { id: number; nodes: string };

type VersionRow = { id: number; config: string };

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/** `nodes` with `prompt` removed from every node that is not an `agent`. */
export const withoutStrayPrompts = (nodes: unknown[]): unknown[] => {
  return nodes.map((node) => {
    if (!isRecord(node) || node.type === 'agent' || !('prompt' in node)) {
      return node;
    }
    return Object.fromEntries(
      Object.entries(node).filter(([key]) => {
        return key !== 'prompt';
      })
    );
  });
};

const graphRows = (context: MigrationContext) => {
  return context.select<GraphRow>({
    sql: `SELECT id, nodes::text AS nodes FROM orchestrations o
           WHERE json_typeof(o.nodes) = 'array'
             AND EXISTS (SELECT 1 FROM json_array_elements(o.nodes) n
                          WHERE ${STRAY_PROMPT})
           ORDER BY id`,
  });
};

const versionRows = (context: MigrationContext) => {
  return context.select<VersionRow>({
    sql: `SELECT id, config::text AS config FROM orchestration_versions v
           WHERE json_typeof(v.config->'nodes') = 'array'
             AND EXISTS (SELECT 1 FROM json_array_elements(v.config->'nodes') n
                          WHERE ${STRAY_PROMPT})
           ORDER BY id`,
  });
};

const tableRows = async <T>(args: {
  context: MigrationContext;
  table: string;
  read: (context: MigrationContext) => Promise<T[]>;
}): Promise<T[]> => {
  return (await args.context.tableExists({ table: args.table }))
    ? args.read(args.context)
    : [];
};

const rewriteGraphs = async (context: MigrationContext): Promise<void> => {
  const rows = await tableRows({
    context,
    table: 'orchestrations',
    read: graphRows,
  });
  context.say(`dropping stray prompts from ${rows.length} orchestrations`);
  await updateJsonColumns({
    context,
    table: 'orchestrations',
    columns: ['nodes'],
    rows: rows.map((row) => {
      return {
        id: row.id,
        nodes: withoutStrayPrompts(JSON.parse(row.nodes) as unknown[]),
      };
    }),
  });
};

const rewriteVersions = async (context: MigrationContext): Promise<void> => {
  const rows = await tableRows({
    context,
    table: 'orchestration_versions',
    read: versionRows,
  });
  context.say(`dropping stray prompts from ${rows.length} versions`);
  await updateJsonColumns({
    context,
    table: 'orchestration_versions',
    columns: ['config'],
    rows: rows.map((row) => {
      const config = JSON.parse(row.config) as Record<string, unknown>;
      return {
        id: row.id,
        config: {
          ...config,
          nodes: withoutStrayPrompts(config.nodes as unknown[]),
        },
      };
    }),
  });
};

export const strayPromptCount = async (
  context: MigrationContext
): Promise<number> => {
  const graphs = await tableRows({
    context,
    table: 'orchestrations',
    read: graphRows,
  });
  const versions = await tableRows({
    context,
    table: 'orchestration_versions',
    read: versionRows,
  });
  return graphs.length + versions.length;
};

export const dropStrayPrompts = async (
  context: MigrationContext
): Promise<void> => {
  await rewriteGraphs(context);
  await rewriteVersions(context);
};

export const orchestrationNodePromptAgentOnly = defineMigration({
  name: '2026-12-13-orchestration-node-prompt-agent-only',
  description:
    'Stored orchestration graphs and versions drop `prompt` from every node that is not an agent node.',
  isApplied: async (context) => {
    return (await strayPromptCount(context)) === 0;
  },
  up: async (context) => {
    await dropStrayPrompts(context);
  },
});
