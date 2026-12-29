import { db } from 'src/db';
import { findDue, settleStreams } from 'src/lib/supervisionDue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { queriesOf, workOf } from '../../fixtures/queryPlans';
import {
  conformanceKind,
  createServiceKey,
  sendAsHost,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

/**
 * A read that scans answers the same as one that goes to its rows, so only the
 * plan tells them apart: this explains what was run, among enough rows for the
 * planner to choose as it does in a large table.
 */

const SUBJECT = 'plan:1';
const ROWS = 3000;

/** Copies of the rows of the test, where no trigger refuses them. */
const COPIES = `
  SET LOCAL session_replication_role = replica;
  INSERT INTO supervisions (public_id, project_id, kind_version_id, kind_key,
    subject, config, config_salt, config_digest, creator_commitment, created_at,
    head, memory, last_evaluated_at)
  SELECT 'sup_plan' || n, project_id, kind_version_id, kind_key, 'copy:' || n,
         config, config_salt, config_digest, creator_commitment,
         created_at - n * interval '1 s', head, memory, last_evaluated_at
    FROM supervisions, generate_series(1, ${ROWS}) AS n;
  INSERT INTO observations (public_id, project_id, stream_id, stream_seq,
    revision, value, value_salt, value_commitment, observed_at, recorded_at,
    observer_type, observer_id, observer_kind, observer_identity,
    observer_salt, observer_commitment, request_digest)
  SELECT 'obs_plan' || n, project_id, stream_id, n + 1, 'r' || n / 100, value,
         value_salt, value_commitment, observed_at, recorded_at, observer_type,
         observer_id, observer_kind, observer_identity, observer_salt,
         observer_commitment, request_digest
    FROM observations, generate_series(1, ${ROWS}) AS n;
  UPDATE observation_streams SET last_seq = last_seq + ${ROWS};
  INSERT INTO observation_streams
    (public_id, project_id, subject, name, observer_identity)
  SELECT 'obs_str_plan' || n, other.id, 'copy:' || n, stream.name,
         stream.observer_identity
    FROM observation_streams stream
    JOIN projects other ON other.id <> stream.project_id,
         generate_series(1, ${ROWS}) AS n;`;

/** Every copy held, in `projects` projects, by stops that are over. */
const heldIn = (projects: number) => {
  return `
  SET LOCAL session_replication_role = replica;
  UPDATE supervisions SET held = true, project_id = -1 - id % ${projects};
  INSERT INTO action_stops (public_id, project_id, reason, created_by,
    created_at, released_by, released_at)
  SELECT 'stop_plan' || n, -1 - n % ${projects}, 'x', '{}', now(), '{}', now()
    FROM generate_series(1, ${ROWS}) AS n;
  ANALYZE action_stops;`;
};

/** Every copy watches one reading, of which everybody else says something. */
const READERS = `
  SET LOCAL session_replication_role = replica;
  INSERT INTO supervision_watches
    (supervision_id, project_id, subject, name, observer_identity)
  SELECT copy.id, copy.project_id, watch.subject, watch.name,
         watch.observer_identity
    FROM supervisions copy, supervision_watches watch
   WHERE copy.public_id LIKE 'sup_plan%';
  UPDATE observation_streams
     SET project_id = (SELECT min(project_id) FROM supervision_watches),
         subject = '${SUBJECT}', observer_identity = public_id, moved_at = now()
   WHERE public_id LIKE 'obs_str_plan%';`;

/** One subject and name alone, observed by many, a hundred times each. */
const CROWD = `
  SET LOCAL session_replication_role = replica;
  DELETE FROM observation_streams WHERE subject <> '${SUBJECT}';
  INSERT INTO observation_streams
    (public_id, project_id, subject, name, observer_identity, last_seq)
  SELECT 'obs_str_crowd' || n, project_id, subject, name, 'crowd:' || n, 100
    FROM observation_streams, generate_series(1, 50) AS n
   WHERE subject = '${SUBJECT}';
  INSERT INTO observations (public_id, project_id, stream_id, stream_seq,
    revision, value, value_salt, value_commitment, observed_at, recorded_at,
    observer_type, observer_id, observer_kind, observer_identity,
    observer_salt, observer_commitment, request_digest)
  SELECT 'obs_crowd' || crowd.id || '_' || n, one.project_id, crowd.id, n,
         one.revision, value, value_salt, value_commitment, observed_at,
         recorded_at, observer_type, observer_id, observer_kind,
         crowd.observer_identity, observer_salt, observer_commitment,
         request_digest
    FROM observations one JOIN observation_streams crowd
      ON crowd.observer_identity LIKE 'crowd:%', generate_series(1, 100) AS n
   WHERE one.stream_seq = 1;`;

describe('the plans of supervisions and observations', () => {
  let adminToken: string;
  let projectId: string;
  let meterKey: string;
  let supervision: { id: string };

  const post = async (path: string, body: object, token = adminToken) => {
    const { status, body: answer } = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send({ project_id: projectId, ...body });
    expect(status).toBe(201);
    return answer;
  };

  const level = () => {
    const reading = {
      subject: SUBJECT,
      name: 'level',
      value: { level: 9 },
      observed_at: new Date().toISOString(),
    };
    return post('/observations', reading, meterKey);
  };

  /** The one query `during` runs that says `naming`. */
  const queryOf = async (naming: string, during: () => Promise<unknown>) => {
    const queries = (await queriesOf(during)).filter((sql) => {
      return sql.includes(naming);
    });
    expect(queries).toHaveLength(1);
    return queries[0];
  };

  const planOf = async (naming: string, during: () => Promise<unknown>) => {
    const query = await queryOf(naming, during);
    const [rows] = await db.sequelize.query(`EXPLAIN ${query}`);
    return rows
      .map((row) => {
        return Object.values(row as Record<string, string>).join('');
      })
      .join('\n');
  };

  const list = (path: string, query: object = {}) => {
    return async () => {
      const { status } = await authenticatedTestClient(adminToken)
        .get(`/api/v1${path}`)
        .query({ project_id: projectId, ...query });
      expect(status).toBe(200);
    };
  };

  beforeAll(async () => {
    ({ adminToken, projectId } = await setupProjectWithUsers({
      prefix: 'supervisionplans',
      policyActions: [],
      createOtherProject: true,
    }));
    const service = 'meter';
    ({ key: meterKey } = await createServiceKey({
      adminToken,
      projectId,
      service,
    }));
    const admin = [
      { type: 'user', id: String(decodeJwtClaims(adminToken).publicId) },
    ];
    await post('/supervision-kinds', { content: conformanceKind('level') });
    supervision = await post('/supervisions', {
      kind: { key: 'level', version: 1 },
      config: {
        subject: SUBJECT,
        act_at: 4,
        back_at: 10,
        aim_at: 20,
        correct_within: 3600,
        silent_for: 600,
        keeps_gains: false,
        fresh_for: 86_400,
        hold_for: 600,
        max_relapses: 1,
        roles: {
          meter: [{ type: 'service', id: service }],
          executor: [{ type: 'service', id: 'executor' }],
          reviewer: admin,
          provisioner: admin,
        },
      },
    });
    await level();
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(COPIES, { transaction });
    });
    await db.sequelize.query(
      'ANALYZE supervisions, observations, observation_streams'
    );
  }, 60_000);

  test('a decision goes straight to the last reading of a revision', async () => {
    const plan = await planOf('WITH asked', () => {
      return sendAsHost(supervision);
    });
    expect(plan).toContain(
      'Index Cond: ((stream_id = stream.id) AND (revision = asked.revision))'
    );
    expect(plan).not.toContain('Seq Scan on observation');
  });

  test('a reading is ordered by the end of its stream', async () => {
    const plan = await planOf('"streamSeq" DESC', level);
    expect(plan).toContain('Anti Join');
    expect(plan).not.toContain('Seq Scan on observations');
  });

  test.each([1, 10, ROWS])(
    'a search goes through what %i projects hold, not that times their stops',
    async (projects) => {
      const query = await queryOf('action_stops', () => {
        return findDue({ limit: 500 });
      });
      const transaction = await db.sequelize.transaction();
      try {
        // The few stops are counted again long before the supervisions are.
        await db.sequelize.query(heldIn(projects), { transaction });
        const work = await workOf({ query, transaction });
        expect(work).toBeLessThan(50 * ROWS);
      } finally {
        await transaction.rollback();
      }
    }
  );

  test.each([
    [
      'a search',
      'action_stops',
      () => {
        return findDue({ limit: 500 });
      },
    ],
    ['a settling', 'checked AS MATERIALIZED', settleStreams],
  ])(
    '%s goes through who reads and who observes, not one times the other',
    async (_, naming, during) => {
      const batch = await queryOf(naming, during);
      const query = batch.replace(/^SET LOCAL [^;]*;/, '');
      const transaction = await db.sequelize.transaction();
      try {
        await db.sequelize.query(READERS, { transaction });
        await db.sequelize.query(
          'ANALYZE supervision_watches, observation_streams',
          { transaction }
        );
        const work = await workOf({ query, transaction });
        expect(work).toBeLessThan(50 * ROWS);
      } finally {
        await transaction.rollback();
      }
    }
  );

  test('a page of supervisions reads no more than the page', async () => {
    const plan = await planOf('FROM "supervisions"', list('/supervisions'));
    expect(plan).toContain('supervisions_project_id_created_at_public_id_idx');
    expect(plan).not.toContain('Sort');
  });

  test('the supervisions of a subject are found by it', async () => {
    const query = { subject: SUBJECT };
    const plan = await planOf(
      'FROM "supervisions"',
      list('/supervisions', query)
    );
    expect(plan).toContain('supervisions_project_id_subject_idx');
  });

  test('a filter on the last action goes through the actions alone', async () => {
    for (const filter of ['pending_action', 'suspended_action']) {
      const plan = await planOf(
        'FROM "supervisions"',
        list('/supervisions', { [filter]: true })
      );
      expect(plan).toContain('supervisions_project_id_action_until_idx');
      expect(plan).not.toContain('Seq Scan on supervisions');
    }
  });

  test('what is due is found as the clock finds it', async () => {
    const plan = await planOf(
      'FROM "supervisions"',
      list('/supervisions', { due: true })
    );
    expect(plan).toContain('supervisions_next_wake_at_idx');
    expect(plan).toContain('supervisions_project_id_held_idx');
    expect(plan).not.toContain('Seq Scan on supervisions');
  });

  test('a filter of observations reads no stream of another project', async () => {
    const query = { subject: SUBJECT };
    const plan = await planOf(
      '"ObservationStream"."subject" = ',
      list('/observations', query)
    );
    expect(plan).toMatch(
      /observation_streams.*\n\s*Index Cond: \(\(project_id = \d+\) AND \(subject = /
    );
  });

  test('a decision among many observers is not worth compiling', async () => {
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(CROWD, { transaction });
    });
    await db.sequelize.query('ANALYZE observations, observation_streams');
    const plan = await planOf('WITH asked', () => {
      return sendAsHost(supervision);
    });
    expect(plan).not.toContain('JIT:');
  });
});
