import type { JsonObject, Kind, SupervisionRecord } from '@naturali/control';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import {
  conformancePaths,
  createServiceKey,
  type Step,
  wake,
} from '../../fixtures/supervisions';
import { sequelize } from '../../setupTestsAfterEnv';
import { authenticatedTestClient } from '../../testClient';

// The database of this file tells a time that a path can move forward: a
// function in the first schema of the path is found before the built-in one.
process.env.PGOPTIONS = '-c search_path=ahead,public,pg_catalog';

const AHEAD = `
  CREATE SCHEMA ahead;
  CREATE TABLE ahead.time (seconds int NOT NULL);
  INSERT INTO ahead.time VALUES (0);
  CREATE FUNCTION ahead.clock_timestamp() RETURNS timestamptz LANGUAGE sql AS
    'SELECT pg_catalog.clock_timestamp() + make_interval(secs => seconds) FROM ahead.time';
  CREATE FUNCTION ahead.statement_timestamp() RETURNS timestamptz LANGUAGE sql STABLE AS
    'SELECT pg_catalog.statement_timestamp() + make_interval(secs => seconds) FROM ahead.time';
`;

/** The seconds that one of a path lasts, far more than its steps take. */
const SECOND = 1000;

const ACTIONS = [
  'observations:CreateObservation',
  'supervisions:AuditSupervision',
  'supervisions:CreateSupervision',
  'supervisions:GetSupervision',
  'supervisions:ListSupervisionRecords',
  'supervisions:PublishSupervisionKind',
  'supervisions:SubmitSupervisionEvent',
];

type Principal = { type: string; id: string };
type Roles = Record<string, Principal[]>;

/** The kind and the config, where each time lasts as many of these seconds. */
const stretched = (kind: Kind, config: JsonObject) => {
  const inputs = kind.inputs.map((input) => {
    const { max_age } = input;
    return max_age ? { ...input, max_age: Number(max_age) * SECOND } : input;
  });
  const times = Object.values(kind.machine.states).flatMap(({ timeout }) => {
    const { var: at } = (timeout?.after ?? {}) as { var?: string };
    return at ? [at.replace('config.', '')] : [];
  });
  const longer = [...new Set(times)].map((time) => {
    return [time, Number(config[time]) * SECOND];
  });
  return {
    content: { ...kind, inputs },
    config: { ...config, ...Object.fromEntries(longer) },
  };
};

describe('the API decides as the core explored', () => {
  let projectId: string;
  let meterKey: string;
  /** The seconds that the database is ahead. */
  let ahead = 0;
  /** The token of each person of a path, by the id it has there. */
  const people: Record<string, string> = {};

  const post = async (path: string, body: object, token = people.r) => {
    const res = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    expect({ path, status: res.status, error: res.body.error }).toEqual({
      path,
      status: expect.any(Number),
    });
    return res.body;
  };

  const get = async (path: string) => {
    const res = await authenticatedTestClient(people.r).get(`/api/v1${path}`);
    expect({ path, status: res.status }).toEqual({ path, status: 200 });
    return res.body;
  };

  const bound = (roles: Roles): Roles => {
    return Object.fromEntries(
      Object.entries(roles).map(([role, [{ type, id }]]) => {
        const principal =
          type === 'user'
            ? { type, id: String(decodeJwtClaims(people[id]).publicId) }
            : { type: 'service', id };
        return [role, [principal]];
      })
    );
  };

  /** The time in the database, some seconds of the path ago. */
  const timeOf = (ago: number) => {
    return new Date(Date.now() + (ahead - ago * SECOND) * 1000).toISOString();
  };

  beforeAll(async () => {
    await sequelize.query(AHEAD);
    const setup = await setupProjectWithUsers({
      prefix: 'supervisionpaths',
      policyActions: [],
    });
    const { adminToken } = setup;
    ({ projectId } = setup);
    for (const id of ['r', 'p', 'a']) {
      people[id] = await createScopedPrincipal({
        adminToken,
        projectId,
        username: `supervisionpaths${id}`,
        actions: ACTIONS,
      });
    }
    ({ key: meterKey } = await createServiceKey({
      adminToken,
      projectId,
      service: 'm',
    }));
  }, 60_000);

  /** What the host does at a step, for a supervision and its subject. */
  const hostOf = (id: string, subject: string) => {
    const last: Record<string, { id: string; name: string }> = {};
    const observe = async (stream: string, body: object) => {
      const observation = { project_id: projectId, subject, ...body };
      last[stream] = await post('/observations', observation, meterKey);
    };
    let sent = 0;
    return async (step: Step): Promise<void> => {
      const { observes, withdraws, sends, wait } = step;
      if (observes) {
        const { stream_id, ago, ...observation } = observes;
        await observe(stream_id, { ...observation, observed_at: timeOf(ago) });
      }
      if (withdraws) {
        const { stream_id } = withdraws;
        const { id: taken, name } = last[stream_id];
        await observe(stream_id, {
          name,
          withdraws: taken,
          observed_at: timeOf(0),
        });
      }
      if (sends) {
        const { by, ...event } = sends;
        sent += 1;
        const { generation } = await get(`/supervisions/${id}`);
        const body = {
          event: { id: `event-${sent}`, ...event },
          expected_generation: generation,
        };
        await post(`/supervisions/${id}/events`, body, people[by]);
      }
      if (wait) {
        ahead += wait * SECOND;
        await sequelize.query(`UPDATE ahead.time SET seconds = ${ahead}`);
      }
      if (step.clock) {
        // It answers null for one that is not due yet.
        expect(await wake(id)).not.toBeNull();
      }
    };
  };

  /** What the executor finds to do. */
  const pendingOf = async (id: string) => {
    const { pending_action } = await get(`/supervisions/${id}`);
    return pending_action?.action ?? null;
  };

  /** Repeats a path until it leads elsewhere, and answers what was seen. */
  const repeat = async (steps: Step[], kind: object, config: JsonObject) => {
    const { subject } = config;
    const body = { project_id: projectId, kind, config };
    const opened = Date.now() + ahead * 1000;
    const { id, created_at } = await post('/supervisions', body, people.p);
    expect(Date.parse(created_at)).toBeGreaterThan(opened - SECOND);
    const act = hostOf(id, String(subject));
    for (const [index, step] of steps.entries()) {
      const { reason, state, pending, takes } = step;
      if (takes) expect(await pendingOf(id)).toEqual(takes);
      await act(step);
      if (!reason) continue;
      const { data } = await get(`/supervisions/${id}/records?limit=100`);
      const { decision } = data.at(-1).record as SupervisionRecord;
      const seen = { reason: decision.reason, state: decision.state_to };
      if (seen.reason !== reason || seen.state !== state) {
        return { step: index, ...seen };
      }
      expect(await pendingOf(id)).toEqual(pending);
    }
    const { verified } = await get(`/supervisions/${id}/audit`);
    return { verified };
  };

  /** Publishes the kind as `key`, and repeats these paths. */
  const repeatAll = async (
    { kind, config, paths }: ReturnType<typeof conformancePaths>,
    key: string = kind.key
  ) => {
    const longer = stretched(kind, config);
    const content = { ...longer.content, key };
    const scope = { project_id: projectId };
    await post('/supervision-kinds', { ...scope, content });
    const published = { key, version: kind.version };
    const roles = bound(config.roles as Roles);
    const ends: Record<string, object> = {};
    for (const [decision, steps] of Object.entries(paths)) {
      const subject = `${key}:${decision}`;
      const own = { ...longer.config, subject, roles };
      ends[decision] = await repeat(steps, published, own);
    }
    return ends;
  };

  test.each(['restock', 'evolution-line'])(
    'every decision of %s, by a shortest path',
    async (name) => {
      const published = conformancePaths(name);
      const verified = Object.keys(published.paths).map((decision) => {
        return [decision, { verified: true }];
      });
      const ends = await repeatAll(published);
      expect(ends).toEqual(Object.fromEntries(verified));
    }
  );

  test('a host that reads another count is found out', async () => {
    const { paths, ...published } = conformancePaths('restock');
    const decision = 'normal > below_min > ordered';
    const steps = paths[decision].map((step) => {
      const { observes } = step;
      const value = { qty: Number(observes?.value.qty) + 1 };
      return observes ? { ...step, observes: { ...observes, value } } : step;
    });
    const spoiled = { ...published, paths: { [decision]: steps } };
    expect(await repeatAll(spoiled, 'restock-spoiled')).toEqual({
      [decision]: { step: 1, reason: 'level_ok', state: 'normal' },
    });
  });
});
