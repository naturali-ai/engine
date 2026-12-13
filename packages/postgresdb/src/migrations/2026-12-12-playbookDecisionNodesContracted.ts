import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import {
  pendingConfirmGrants,
  rewriteConfirmGrants,
} from './2026-12-12-playbookDecisionNodes';
import { updateJsonColumns } from './jsonColumnWrites';

/**
 * contract-of: 2026-12-12-playbook-decision-nodes
 *
 * Rewrites every stored playbook `confirm` node into the `decision` node it is,
 * and the confirmation grants the previous release wrote while the expand
 * deployed.
 */

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const isConfirm = (node: unknown): node is Record<string, unknown> => {
  return isRecord(node) && node.kind === 'confirm';
};

const rewriteDefinition = (definition: unknown): unknown => {
  if (!isRecord(definition) || !Array.isArray(definition.nodes)) {
    return definition;
  }
  const nodes: unknown[] = definition.nodes;
  return {
    ...definition,
    nodes: nodes.map((node) => {
      return isConfirm(node) ? { ...node, kind: 'decision' } : node;
    }),
  };
};

const rewriteConfig = (config: unknown): unknown => {
  if (!isRecord(config) || !('definition' in config)) return config;
  return { ...config, definition: rewriteDefinition(config.definition) };
};

const rewriteTemplate = (template: unknown): unknown => {
  if (!isRecord(template) || !isRecord(template.resources)) return template;
  return {
    ...template,
    resources: Object.fromEntries(
      Object.entries(template.resources).map(([logicalId, resource]) => {
        if (!isRecord(resource) || resource.type !== 'playbook') {
          return [logicalId, resource];
        }
        return [
          logicalId,
          { ...resource, properties: rewriteConfig(resource.properties) },
        ];
      })
    ),
  };
};

type Target = {
  table: string;
  column: string;
  where?: string;
  rewrite: (value: unknown) => unknown;
};

const TARGETS: Target[] = [
  { table: 'playbooks', column: 'definition', rewrite: rewriteDefinition },
  { table: 'playbook_versions', column: 'config', rewrite: rewriteConfig },
  { table: 'formations', column: 'template', rewrite: rewriteTemplate },
  {
    table: 'formation_resources',
    column: 'last_applied_properties',
    where: `resource_type = 'playbook'`,
    rewrite: rewriteConfig,
  },
];

type Pending = { target: Target; rows: Array<Record<string, unknown>> };

const pendingNodes = async (context: MigrationContext): Promise<Pending[]> => {
  const pending: Pending[] = [];
  for (const target of TARGETS) {
    const { table, column } = target;
    if (
      !(await context.tableExists({ table })) ||
      !(await context.columnExists({ table, column }))
    ) {
      continue;
    }
    const rows = await context.select<{ id: number; text: string }>({
      sql: `SELECT id, ${column}::text AS text FROM ${table}
             WHERE strpos(${column}::text, '"confirm"') > 0
               ${target.where ? `AND ${target.where}` : ''}
             ORDER BY id`,
    });
    const changed = rows.flatMap((row) => {
      const before: unknown = JSON.parse(row.text);
      const value = target.rewrite(before);
      return JSON.stringify(value) === JSON.stringify(before)
        ? []
        : [{ id: row.id, [column]: value }];
    });
    if (changed.length > 0) pending.push({ target, rows: changed });
  }
  return pending;
};

export const playbookDecisionNodesContracted = defineMigration({
  name: '2026-12-12-playbook-decision-nodes-contracted',
  description:
    'Rewrites stored playbook confirm nodes into decision nodes and reruns the confirmation grant rewrite.',
  isApplied: async (context) => {
    return (
      (await pendingNodes(context)).length === 0 &&
      (await pendingConfirmGrants(context)).length === 0
    );
  },
  up: async (context) => {
    const pending = await pendingNodes(context);
    for (const { target, rows } of pending) {
      context.say(`rewriting confirm nodes in ${rows.length} ${target.table}`);
      await updateJsonColumns({
        context,
        table: target.table,
        columns: [target.column],
        rows,
      });
    }
    await rewriteConfirmGrants(context);
  },
});
