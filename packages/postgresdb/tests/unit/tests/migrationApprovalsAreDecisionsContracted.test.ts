import type { RunResult, Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_approvals_are_decisions_contracted_${process.pid}`;
const EXPAND = '2026-12-12-approvals-are-decisions';
const NAME = '2026-12-13-approvals-are-decisions-contracted';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

afterAll(async () => {
  await dropDatabase(DATABASE);
});

describe(NAME, () => {
  let client: Sequelize;
  let firstRun: RunResult;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE orchestration_runs (
        id serial PRIMARY KEY, public_id varchar(32));
      CREATE TYPE enum_approval_items_origin AS ENUM
        ('node', 'tool_call', 'task_transition');
      CREATE TYPE enum_approval_items_status AS ENUM
        ('pending', 'approved', 'rejected', 'expired');
      CREATE TABLE approval_items (
        id serial PRIMARY KEY, public_id varchar(32), project_id integer,
        origin enum_approval_items_origin, status enum_approval_items_status,
        proposed_action json, reasoning text, evidence json,
        predicted_impact text, expires_at timestamptz, dedup_key varchar(255),
        orchestration_run_id integer, node_id varchar(255),
        generation_id varchar(32), session_id varchar(32),
        agent_id varchar(32), task_id varchar(32),
        task_transition varchar(255), idempotency_key varchar(255),
        idempotency_digest varchar(64), task_payload jsonb,
        policy_version varchar(64), previous_item_id varchar(32),
        created_at timestamptz, updated_at timestamptz);
      CREATE TABLE decisions (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        project_id integer NOT NULL, questions json, status varchar(255),
        answerer_type varchar(16), expires_at timestamptz,
        created_at timestamptz, updated_at timestamptz);
      CREATE TABLE policies (id serial PRIMARY KEY, document json NOT NULL);
      CREATE TYPE enum_activity_entries_kind AS ENUM
        ('action_executed', 'approval_created', 'approval_resolved',
         'decision_answered', 'decision_created');
      CREATE TABLE activity_entries (
        id serial PRIMARY KEY, public_id varchar(32),
        kind enum_activity_entries_kind NOT NULL);
    `);
    await runnerFor({ client }).run({ names: [EXPAND] });
    // What the previous release writes after the expand ran.
    await client.query(`
      INSERT INTO approval_items
        (public_id, project_id, origin, status, generation_id, expires_at,
         created_at, updated_at)
      VALUES
        ('apr_late', 7, 'tool_call', 'pending', 'gen_1',
         now() + interval '1 day', now(), now()),
        ('apr_done', 7, 'tool_call', 'approved', 'gen_2', now(), now(),
         now());
      INSERT INTO policies (document) VALUES
        ('{"statement":[{"effect":"Allow","action":["approvals:GetApproval"]}]}');
      INSERT INTO activity_entries (public_id, kind) VALUES
        ('act_1', 'approval_created'), ('act_2', 'approval_resolved'),
        ('act_3', 'action_executed');
    `);
    firstRun = await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('a database holding approval_items runs it', () => {
    expect(firstRun.applied).toEqual([NAME]);
  });

  test('a pending approval left behind becomes a pending decision', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT public_id, status, source_type, source_id FROM decisions',
      })
    ).toEqual([
      {
        public_id: 'apr_late',
        status: 'pending',
        source_type: 'generation',
        source_id: 'gen_1',
      },
    ]);
  });

  test('stored approvals grants name the deciders actions', async () => {
    expect(
      await selectRows({ client, sql: 'SELECT document FROM policies' })
    ).toEqual([
      {
        document: {
          statement: [{ effect: 'Allow', action: ['deciders:GetDecision'] }],
        },
      },
    ]);
  });

  test('approval activity kinds name the decision kinds', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT public_id, kind::text AS kind FROM activity_entries ORDER BY public_id',
      })
    ).toEqual([
      { public_id: 'act_1', kind: 'decision_created' },
      { public_id: 'act_2', kind: 'decision_answered' },
      { public_id: 'act_3', kind: 'action_executed' },
    ]);
  });

  test('drops approval_items and its enum types', async () => {
    expect(
      await selectRows({
        client,
        sql: `SELECT tablename AS name FROM pg_tables WHERE tablename = 'approval_items'
              UNION ALL
              SELECT typname AS name FROM pg_type
               WHERE typname IN ('enum_approval_items_origin', 'enum_approval_items_status')`,
      })
    ).toEqual([]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([]);
  });
});

describe(`${NAME} on a database that predates the tables`, () => {
  const EMPTY = `${DATABASE}_empty`;
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(EMPTY);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(EMPTY);
  });

  test('it records itself without running', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.detected).toEqual([NAME]);
  });
});
