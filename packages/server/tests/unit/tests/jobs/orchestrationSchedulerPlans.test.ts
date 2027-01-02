import { db } from 'src/db';
import { reapOrphanedRuns, wakeDueRuns } from 'src/lib/orchestrationScheduler';
import type { Sweep } from 'src/lib/scheduler';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { queriesOf, workOf } from '../../fixtures/queryPlans';
import { authenticatedTestClient } from '../../testClient';

/**
 * Both sweeps run every few seconds in every task, so what they read must not
 * grow with the runs that are over. Finished copies keep a past wake and lease,
 * so only the status tells them apart from a due run.
 */

const ROWS = 3000;

const FINISHED = `
  SET LOCAL session_replication_role = replica;
  INSERT INTO orchestration_runs (public_id, orchestration_id,
    orchestration_version, project_id, status, state, active_nodes, artifacts,
    wake_at, lease_expires_at, created_at, updated_at)
  SELECT 'run_plan' || n, orchestration_id, orchestration_version, project_id,
         (ARRAY['completed', 'failed', 'cancelled', 'expired'])[1 + n % 4]
           ::enum_orchestration_runs_status,
         state, active_nodes, artifacts, now() - interval '1 h',
         now() - interval '1 h', created_at, updated_at
    FROM orchestration_runs, generate_series(1, ${ROWS}) AS n;
  ANALYZE orchestration_runs;`;

beforeAll(async () => {
  const { userToken, projectId } = await setupProjectWithUsers({
    prefix: 'orchschedplans',
    policyActions: ['orchestrations:CreateOrchestration'],
    createNoPermUser: false,
  });
  const res = await authenticatedTestClient(userToken)
    .post('/api/v1/orchestrations')
    .send({
      project_id: projectId,
      name: 'Plans',
      nodes: [{ id: 'a', type: 'transform', expression: 'A' }],
      edges: [],
    });
  expect(res.status).toBe(201);
  const orchestration = await db.Orchestration.findOne({
    where: { publicId: res.body.id },
  });
  const project = await db.Project.findOne({ where: { publicId: projectId } });
  await db.OrchestrationRun.create({
    orchestrationId: orchestration!.id as number,
    orchestrationVersion: 1,
    projectId: project!.id as number,
    status: 'completed',
  });
});

const queryOf = async (sweep: Sweep) => {
  const queries = (
    await queriesOf(() => {
      return sweep({ now: new Date() });
    })
  ).filter((sql) => {
    return sql.includes('FROM "orchestration_runs"');
  });
  expect(queries).toHaveLength(1);
  return queries[0];
};

test.each([
  ['waking', wakeDueRuns, 'orchestration_runs_wake_at_idx'],
  ['reaping', reapOrphanedRuns, 'orchestration_runs_lease_expires_at_idx'],
])('%s reads none of thousands of finished runs', async (_, sweep, index) => {
  const query = await queryOf(sweep);
  const transaction = await db.sequelize.transaction();
  try {
    await db.sequelize.query(FINISHED, { transaction });
    const [[{ count }]] = (await db.sequelize.query(
      `SELECT count(*)::int AS count FROM orchestration_runs
          WHERE public_id LIKE 'run_plan%'`,
      { transaction }
    )) as [[{ count: number }], unknown];
    expect(count).toBe(ROWS);

    const [plan] = await db.sequelize.query(`EXPLAIN ${query}`, {
      transaction,
    });
    expect(JSON.stringify(plan)).toContain(index);
    expect(await workOf({ query, transaction })).toBeLessThan(10);
  } finally {
    await transaction.rollback();
  }
});
