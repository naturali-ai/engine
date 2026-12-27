import { db } from 'src/db';
import type { Transaction } from 'src/lib/dbTransaction';

/** What `during` runs in the database, each as it could be run again. */
export const queriesOf = async (
  during: () => Promise<unknown>
): Promise<string[]> => {
  const executed: string[] = [];
  const { logging } = db.sequelize.options;
  db.sequelize.options.logging = (sql: string) => {
    executed.push(sql.replace(/^Executing \([^)]*\): /, ''));
  };
  try {
    await during();
  } finally {
    db.sequelize.options.logging = logging;
  }
  return executed;
};

type PlanNode = { [key: string]: unknown; Plans?: PlanNode[] };

const rowsOf = (node: PlanNode): number => {
  const rows = Object.entries(node).flatMap(([key, value]) => {
    return /^(Actual Rows|Rows Removed by .*)$/.test(key)
      ? [Number(value)]
      : [];
  });
  const own = rows.reduce((sum, each) => {
    return sum + each * Number(node['Actual Loops']);
  }, 0);
  return (node.Plans ?? []).reduce((sum, each) => {
    return sum + rowsOf(each);
  }, own);
};

/** The rows every node of the plan went through, those it left out included. */
export const workOf = async (args: {
  query: string;
  transaction?: Transaction;
}): Promise<number> => {
  const { query, transaction } = args;
  const [rows] = await db.sequelize.query(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${query}`,
    { transaction }
  );
  const [{ 'QUERY PLAN': plans }] = rows as [
    { 'QUERY PLAN': { Plan: PlanNode }[] },
  ];
  return rowsOf(plans[0].Plan);
};
