import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import {
  withDecisionExpiry,
  withGuardrailClasses,
  withGuardrailConfigClasses,
} from '../../../src/utils/guardrailVocabulary';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_guardrail_outcomes_${process.pid}`;
const NAME = '2026-12-13-guardrail-outcomes';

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

// expand-contract: 2026-12-13-guardrail-outcomes
describe('withGuardrailClasses', () => {
  test('a letter class takes its name', () => {
    expect(withGuardrailClasses({ class: 'D', default_class: 'A' })).toEqual({
      class: 'block',
      default_class: 'execute',
    });
  });

  test('a letter expression maps each letter it yields', () => {
    const expression = { if: [GUARD, 'B', 'C'] };
    expect(withGuardrailClasses({ class: expression })).toEqual({
      class: {
        if: [
          { '==': [expression, 'A'] },
          'execute',
          { '==': [expression, 'B'] },
          'guard',
          { '==': [expression, 'C'] },
          'require_decision',
          { '==': [expression, 'D'] },
          'block',
          null,
        ],
      },
    });
  });

  test('escalate becomes a class that requires a decision when the guard fails', () => {
    expect(
      withGuardrailClasses({ class: 'B', guard: GUARD, escalate: true })
    ).toEqual({
      class: { if: [GUARD, 'execute', 'require_decision'] },
      default_class: 'require_decision',
    });
  });

  test('escalate keeps a block default', () => {
    expect(
      withGuardrailClasses({
        class: 'B',
        guard: GUARD,
        escalate: true,
        default_class: 'D',
      })
    ).toEqual({
      class: { if: [GUARD, 'execute', 'require_decision'] },
      default_class: 'block',
    });
  });

  test('escalate: false is dropped and the guard kept', () => {
    expect(
      withGuardrailClasses({ class: 'B', guard: GUARD, escalate: false })
    ).toEqual({ class: 'guard', guard: GUARD });
  });

  test('a named document is returned as it is', () => {
    const named = {
      class: {
        if: [{ '==': [{ var: 'args.grade' }, 'A'] }, 'execute', 'block'],
      },
      default_class: 'require_decision',
    };
    expect(withGuardrailClasses(named)).toBe(named);
    expect(withGuardrailClasses(null)).toBeNull();
  });

  test('a version config and an agent version config are read the same way', () => {
    expect(withGuardrailConfigClasses({ document: { class: 'C' } })).toEqual({
      document: { class: 'require_decision' },
    });
    expect(
      withDecisionExpiry({ name: 'a', on_approval_expiry: 'react' })
    ).toEqual({ name: 'a', on_decision_expiry: 'react' });
    const current = { on_decision_expiry: null };
    expect(withDecisionExpiry(current)).toBe(current);
  });
});

afterAll(async () => {
  await dropDatabase(DATABASE);
});

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE guardrails (id serial PRIMARY KEY, document json NOT NULL);
      INSERT INTO guardrails (document) VALUES
        ('{"class":"C"}'),
        ('{"class":"B","guard":{"<":[{"var":"args.amount"},500]},"escalate":true}'),
        ('{"class":"execute"}');
      CREATE TABLE guardrail_versions (id serial PRIMARY KEY, config json NOT NULL);
      INSERT INTO guardrail_versions (config) VALUES ('{"document":{"class":"D"}}');
      CREATE TABLE agent_versions (id serial PRIMARY KEY, config json NOT NULL);
      INSERT INTO agent_versions (config) VALUES
        ('{"name":"a","on_approval_expiry":"react"}'),
        ('{"name":"b","on_decision_expiry":null}');
      CREATE TABLE guardrail_evaluations (
        id serial PRIMARY KEY, resolved_class text NOT NULL, decision text NOT NULL
      );
      INSERT INTO guardrail_evaluations (resolved_class, decision) VALUES
        ('C', 'route_to_approval'), ('D', 'blocked'), ('B', 'tripwire'), ('A', 'execute'),
        ('guard', 'trip');
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('stored documents take the class names', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT document FROM guardrails ORDER BY id',
      })
    ).toEqual([
      { document: { class: 'require_decision' } },
      {
        document: {
          class: { if: [GUARD, 'execute', 'require_decision'] },
          default_class: 'require_decision',
        },
      },
      { document: { class: 'execute' } },
    ]);
    expect(
      await selectRows({
        client,
        sql: 'SELECT config FROM guardrail_versions ORDER BY id',
      })
    ).toEqual([{ config: { document: { class: 'block' } } }]);
  });

  test('archived agent versions name on_decision_expiry', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT config FROM agent_versions ORDER BY id',
      })
    ).toEqual([
      { config: { name: 'a', on_decision_expiry: 'react' } },
      { config: { name: 'b', on_decision_expiry: null } },
    ]);
  });

  test('recorded evaluations take the class and outcome names', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT resolved_class, decision FROM guardrail_evaluations ORDER BY id',
      })
    ).toEqual([
      { resolved_class: 'require_decision', decision: 'require_decision' },
      { resolved_class: 'block', decision: 'block' },
      { resolved_class: 'guard', decision: 'trip' },
      { resolved_class: 'execute', decision: 'execute' },
      { resolved_class: 'guard', decision: 'trip' },
    ]);
  });

  test('a second run is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([]);
  });
});
