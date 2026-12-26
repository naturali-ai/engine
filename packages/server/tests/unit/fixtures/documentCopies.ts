import { db } from 'src/db';

/**
 * Copies the document at `path`, with its file and its one chunk, `copies`
 * times within its project, and counts the tables again for the planner. SQL
 * rather than requests: enough rows to give a plan its shape in a large table
 * is past a test's budget through the API. `path` is of one project only.
 */
export const copyDocument = async (args: { path: string; copies: number }) => {
  const file = `SELECT id FROM files WHERE path = '${args.path}'`;
  const document = `SELECT id FROM documents WHERE file_id = (${file})`;
  const tables = [
    {
      table: 'files',
      where: `id = (${file})`,
      own: `'path', path || '.' || n`,
    },
    {
      table: 'documents',
      where: `id = (${document})`,
      own: `'file_id', 100000 + n`,
    },
    {
      table: 'document_chunks',
      where: `document_id = (${document})`,
      own: `'document_id', 100000 + n`,
    },
  ];
  for (const { table, where, own } of tables) {
    await db.sequelize.query(
      `INSERT INTO ${table}
       SELECT (jsonb_populate_record(source, jsonb_build_object(
                'id', 100000 + n, 'public_id', 'copy_' || n, ${own}))).*
         FROM ${table} source, generate_series(1, ${args.copies}) n
        WHERE ${where}`
    );
  }
  await db.sequelize.query('ANALYZE files, documents, document_chunks');
};
