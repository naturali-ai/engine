import type { RunResult, Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_guardrail_outcomes_contracted_${process.pid}`;
const EXPAND = '2026-12-13-guardrail-outcomes';
const NAME = '2026-12-14-guardrail-outcomes-contracted';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const GUARD = { '<': [{ var: 'args.amount' }, 500] };

afterAll(async () => {
  await dropDatabase(DATABASE);
});

describe(NAME, () => {
  let client: Sequelize;
  let firstRun: RunResult;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE guardrails (id serial PRIMARY KEY, document json NOT NULL);
      CREATE TABLE guardrail_versions (id serial PRIMARY KEY, config json NOT NULL);
      CREATE TABLE agent_versions (id serial PRIMARY KEY, config json NOT NULL);
      CREATE TABLE guardrail_evaluations (
        id serial PRIMARY KEY, resolved_class text NOT NULL, decision text NOT NULL);
      CREATE TYPE enum_exception_items_kind AS ENUM
        ('run_failed', 'decision_expired', 'approval_expired', 'manual');
      CREATE TABLE exception_items (
        id serial PRIMARY KEY, kind enum_exception_items_kind NOT NULL);
    `);
    await runnerFor({ client }).run({ names: [EXPAND] });
    // What the previous release writes after the expand ran.
    await client.query(`
      INSERT INTO guardrails (document) VALUES
        ('{"class":"B","guard":{"<":[{"var":"args.amount"},500]},"escalate":true}'),
        ('{"class":"execute"}');
      INSERT INTO guardrail_versions (config) VALUES ('{"document":{"class":"D"}}');
      INSERT INTO agent_versions (config) VALUES
        ('{"name":"a","on_approval_expiry":"react"}');
      INSERT INTO guardrail_evaluations (resolved_class, decision) VALUES
        ('C', 'route_to_approval'), ('B', 'tripwire'), ('execute', 'execute');
      INSERT INTO exception_items (kind) VALUES
        ('approval_expired'), ('run_failed');
    `);
    firstRun = await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('a database holding the old vocabulary runs it', () => {
    expect(firstRun.applied).toEqual([NAME]);
  });

  test('guardrail documents and versions take the class names', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT document FROM guardrails ORDER BY id',
      })
    ).toEqual([
      {
        document: {
          class: { if: [GUARD, 'execute', 'require_decision'] },
          default_class: 'require_decision',
        },
      },
      { document: { class: 'execute' } },
    ]);
    expect(
      await selectRows({ client, sql: 'SELECT config FROM guardrail_versions' })
    ).toEqual([{ config: { document: { class: 'block' } } }]);
  });

  test('agent versions name on_decision_expiry', async () => {
    expect(
      await selectRows({ client, sql: 'SELECT config FROM agent_versions' })
    ).toEqual([{ config: { name: 'a', on_decision_expiry: 'react' } }]);
  });

  test('evaluations take the class and outcome names', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT resolved_class, decision FROM guardrail_evaluations ORDER BY id',
      })
    ).toEqual([
      { resolved_class: 'require_decision', decision: 'require_decision' },
      { resolved_class: 'guard', decision: 'trip' },
      { resolved_class: 'execute', decision: 'execute' },
    ]);
  });

  test('an expired-approval exception is a decision_expired one', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT kind::text AS kind FROM exception_items ORDER BY id',
      })
    ).toEqual([{ kind: 'decision_expired' }, { kind: 'run_failed' }]);
  });

  test('a second run is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([]);
  });
});
