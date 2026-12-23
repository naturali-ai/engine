import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { timeoutFromEnv, withStatementTimeout } from './statementTimeout';

/**
 * Statement timeout of every knowledge and memory search query. A search that
 * outruns it ends as `QUERY_TIMEOUT` instead of holding its connection, and the
 * caller's gateway, for minutes.
 */
const searchTimeoutMs = (): number => {
  return timeoutFromEnv({ env: 'KNOWLEDGE_QUERY_TIMEOUT_MS', fallback: 30000 });
};

/** Runs one search query under the search statement timeout. */
export const withBoundedSearch = async <T>(args: {
  run: (options: { transaction: Transaction }) => Promise<T>;
}): Promise<T> => {
  const timeoutMs = searchTimeoutMs();
  return withStatementTimeout({
    timeoutMs,
    message: `The search ran past ${timeoutMs} ms. Narrow it with \`document_paths\`, \`memory_store_ids\` or \`tags\`, or lower \`limit\`.`,
    run: args.run,
  });
};

/** Sequelize fragment type `@ttoss/postgresdb` does not re-export. */
type Literal = ReturnType<typeof db.sequelize.literal>;

/**
 * Selections of at most this many rows are measured exactly.
 *
 * Exact costs one out-of-line vector read per selected row and misses none of
 * the nearest. An index walk costs one per row it visits, selected or not, and
 * can miss some.
 */
const DEFAULT_EXACT_SEARCH_MAX_ROWS = 4000;

const exactSearchMaxRows = (): number => {
  return timeoutFromEnv({
    env: 'KNOWLEDGE_EXACT_SEARCH_MAX_ROWS',
    fallback: DEFAULT_EXACT_SEARCH_MAX_ROWS,
  });
};

/**
 * The vector is interpolated rather than escaped because it is a list of
 * numbers this process produced; nothing caller-supplied reaches SQL through
 * it.
 */
const distanceSql = (args: { column: string; embedding: number[] }): string => {
  return `${args.column} <=> '[${args.embedding.join(',')}]'`;
};

/** What a search hands the query of its rows; the query passes on all of it. */
export type VectorFindOptions = {
  attributes: string[] | { include: Array<[Literal, string]> };
  order?: Literal;
  limit: number;
  offset?: number;
  subQuery: false;
  transaction: Transaction;
};

type VectorSearchArgs<Row> = {
  /** The vector column, qualified with its alias in `find`'s query. */
  column: string;
  embedding: number[];
  limit: number;
  /**
   * Runs one query over the rows this search may answer with. It holds the
   * model, the joins and every filter, so the selection counted and the
   * selection ranked are one selection.
   */
  find: (options: VectorFindOptions) => Promise<Row[]>;
};

/**
 * Whether the selection holds more than `rows` rows. It stops at that many
 * rather than counting them all, and reads no vector.
 */
const selectsMoreThan = async <Row>(args: {
  rows: number;
  find: VectorSearchArgs<Row>['find'];
  transaction: Transaction;
}): Promise<boolean> => {
  const beyond = await args.find({
    attributes: ['id'],
    offset: args.rows,
    limit: 1,
    subQuery: false,
    transaction: args.transaction,
  });
  return beyond.length > 0;
};

const findInOrder = async <Row>(args: {
  search: VectorSearchArgs<Row>;
  distance: string;
  transaction: Transaction;
}): Promise<Row[]> => {
  const distance = db.sequelize.literal(args.distance);
  return args.search.find({
    attributes: { include: [[distance, 'distance']] },
    order: distance,
    limit: args.search.limit,
    subQuery: false,
    transaction: args.transaction,
  });
};

/**
 * The `limit` rows of a selection nearest to `embedding`, nearest first, each
 * carrying its cosine distance as `distance`. Every vector search is this one.
 *
 * A selection of at most `exactSearchMaxRows` is measured whole: the `+ 0`
 * leaves the index no ordering to answer. The planner cannot make that choice,
 * because it does not price reading vectors stored out of line, and walks
 * thousands of another scope's rows where the selection holds a few hundred.
 *
 * A larger selection is the planner's. If it walks the index, the nearest rows
 * are proposed before the query's filters run, so a scope behind nearer rows
 * of another could come back empty; the iterative scan (pgvector 0.8 or newer)
 * keeps widening the walk until the limit is met after filtering.
 * `strict_order`, not `relaxed_order`: the ordering of `score` is what the
 * knowledge and memories contracts guarantee. `SET LOCAL`, because a plain
 * `SET` would leak onto the pooled connection.
 */
export const searchByVector = async <Row>(
  search: VectorSearchArgs<Row>
): Promise<Row[]> => {
  const distance = distanceSql(search);
  return withBoundedSearch({
    run: async ({ transaction }) => {
      const large = await selectsMoreThan({
        rows: exactSearchMaxRows(),
        find: search.find,
        transaction,
      });
      if (!large) {
        return findInOrder({
          search,
          distance: `(${distance}) + 0`,
          transaction,
        });
      }
      await db.sequelize.query(
        "SET LOCAL hnsw.iterative_scan = 'strict_order'",
        { transaction }
      );
      return findInOrder({ search, distance, transaction });
    },
  });
};

/** Where each kind of vector is stored, and the column naming its owner. */
const VECTOR_TABLES = {
  document_chunks: 'id',
  memory_contents: 'id',
  task_embeddings: 'task_id',
} as const;

/** The distance of each named row to `embedding`; a row with no vector has none. */
export const readDistances = async (args: {
  table: keyof typeof VECTOR_TABLES;
  keys: number[];
  embedding: number[];
  transaction?: Transaction;
}): Promise<Map<number, number>> => {
  if (args.keys.length === 0) return new Map();
  const key = VECTOR_TABLES[args.table];
  const [rows] = await db.sequelize.query(
    `SELECT "${key}" AS "key",
            ${distanceSql({ column: '"embedding"', embedding: args.embedding })} AS "distance"
     FROM "${args.table}"
     WHERE "${key}" IN (:keys) AND "embedding" IS NOT NULL`,
    {
      replacements: { keys: args.keys },
      transaction: args.transaction,
    }
  );
  return new Map(
    (rows as Array<{ key: number; distance: number }>).map((row) => {
      return [row.key, row.distance];
    })
  );
};

/**
 * Gives rows another channel ranked their `distance`, as a vector search would.
 *
 * Read after that channel's own `limit`: selected beside its ranking, the
 * distance is computed for every row that matched, and reads as many vectors.
 */
export const attachDistances = async <
  Row extends { setDataValue: (key: 'distance', value: number) => void },
>(args: {
  rows: Row[];
  table: keyof typeof VECTOR_TABLES;
  keyOf: (row: Row) => number;
  /** Absent when the search has no vector to measure against. */
  embedding: number[] | undefined;
  transaction: Transaction;
}): Promise<Row[]> => {
  if (!args.embedding) return args.rows;
  const distances = await readDistances({
    table: args.table,
    keys: args.rows.map(args.keyOf),
    embedding: args.embedding,
    transaction: args.transaction,
  });
  for (const row of args.rows) {
    const distance = distances.get(args.keyOf(row));
    if (distance !== undefined) row.setDataValue('distance', distance);
  }
  return args.rows;
};
