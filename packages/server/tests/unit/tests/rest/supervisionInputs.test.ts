import type { JsonObject, Kind } from '@naturali/control';
import { db } from 'src/db';
import { signToken } from 'src/lib/signedTokens';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { pollFor } from '../../fixtures/poll';
import {
  conformanceKind,
  createServiceKey,
  levelConfig,
  sendAsHost,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

const SUBJECT = 'repo:main';
const BASE = 'r1';

type Named = { type: string; id: string };

type Input = {
  name: string;
  status: string;
  candidates: { observation_id: string }[];
};

/** A conformance kind whose meter may be any credential, or only `takes`. */
const kindOf = (args: {
  name: string;
  key: string;
  takes?: string[];
  revision?: string;
}): JsonObject => {
  const { name, key, revision } = args;
  const kind = conformanceKind(name) as JsonObject & {
    roles: JsonObject;
    inputs: { observation: JsonObject }[];
  };
  const [input] = kind.inputs;
  const observation = {
    ...input.observation,
    ...(revision === undefined ? {} : { revision }),
  };
  const { takes = ['agent', 'human', 'service'] } = args;
  const meter = { class: 'observer', principal_kind: takes };
  return {
    ...kind,
    key,
    version: 1,
    roles: { ...kind.roles, meter },
    inputs: [{ ...input, observation }],
  };
};

const ANY = kindOf({ name: 'level', key: 'level-any' });
const PEOPLE = kindOf({
  name: 'level',
  key: 'level-people',
  takes: ['human'],
});
const REVISED = kindOf({
  name: 'level',
  key: 'level-revised',
  revision: BASE,
});
const CAUSED = kindOf({
  name: 'four-eyes',
  key: 'four-eyes-people',
  takes: ['human'],
});

/** One stream more than an input holds. */
const CROWD = 65;

let seq = 0;
const unique = (prefix: string) => {
  seq += 1;
  return `${prefix}:${seq}`;
};

describe('what an input reads', () => {
  let adminToken: string;
  let projectId: string;
  let admin: Named;
  /** Who measures, signed in and by two keys. A config binds one of them. */
  let meter: { token: string; user: Named };
  let bound: { key: string; principal: Named };
  let unbound: { key: string; principal: Named };
  let approver: { token: string; user: Named };

  const post = async (path: string, body: object, token = adminToken) => {
    const { status, body: answer } = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    expect({ path, status, error: answer.error }).toEqual({
      path,
      status: expect.any(Number),
    });
    return answer;
  };

  const userOf = (token: string): Named => {
    return { type: 'user', id: String(decodeJwtClaims(token).publicId) };
  };

  const person = async (username: string) => {
    const token = await createScopedPrincipal({
      adminToken,
      projectId,
      username,
      actions: [
        'api-keys:CreateApiKey',
        'observations:CreateObservation',
        'supervisions:SubmitSupervisionEvent',
      ],
    });
    return { token, user: userOf(token) };
  };

  const keyOf = async (token: string) => {
    const body = { name: 'meter', project_id: projectId };
    const { id, key } = await post('/api-keys', body, token);
    return { key, principal: { type: 'api_key', id } };
  };

  const measure = async (token: string, reading: object): Promise<string> => {
    const observed_at = new Date().toISOString();
    const body = { project_id: projectId, observed_at, ...reading };
    return (await post('/observations', body, token)).id;
  };

  const supervise = async (key: string, config: object) => {
    const kind = { key, version: 1 };
    return post('/supervisions', { project_id: projectId, kind, config });
  };

  /** Fills a shelf below 5, by what `meters` say. */
  const shelf = async (
    kind: JsonObject,
    meters: Named[],
    changes: JsonObject = {}
  ) => {
    const { id, subject } = await supervise(String(kind.key), {
      ...levelConfig({ subject: unique('store'), meters, person: admin }),
      ...changes,
    });
    const level = (token: string, count: number, changes: object = {}) => {
      const reading = { subject, name: 'level', value: { level: count } };
      return measure(token, { ...reading, ...changes });
    };
    return { id, level };
  };

  /** The reading again in as many streams of its observer, without a cause. */
  const crowd = async (reading: string, recordedAt: string) => {
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(
        `SET LOCAL session_replication_role = replica;
         WITH one AS (SELECT * FROM observations WHERE public_id = :reading),
         streams AS (
           INSERT INTO observation_streams
             (public_id, project_id, subject, name, observer_identity, last_seq)
           SELECT 'crowd_' || n || one.public_id, stream.project_id, subject,
                  name, 'crowd:' || n, 1
             FROM one JOIN observation_streams stream ON stream.id = stream_id,
                  generate_series(1, ${CROWD}) AS n
           RETURNING id
         )
         INSERT INTO observations (public_id, project_id, stream_id, stream_seq,
           value, value_salt, value_commitment, observed_at, recorded_at,
           observer_type, observer_id, observer_kind, observer_identity,
           observer_salt, observer_commitment, request_digest)
         SELECT 'crowd_' || streams.id, project_id, streams.id, 1, value,
                value_salt, value_commitment, observed_at,
                :recordedAt::timestamptz, observer_type, observer_id,
                observer_kind, observer_identity, observer_salt,
                observer_commitment, request_digest
           FROM one, streams`,
        { replacements: { reading, recordedAt }, transaction }
      );
    });
  };

  const decisionOf = async (id: string) => {
    const { record } = (await sendAsHost({ id })).record;
    return { reason: record.decision.reason, chosen: record.inputs[0].chosen };
  };

  beforeAll(async () => {
    ({ adminToken, projectId } = await setupProjectWithUsers({
      prefix: 'supervisioninputs',
      policyActions: [],
    }));
    admin = userOf(adminToken);
    meter = await person('supervisioninputsmeter');
    approver = await person('supervisioninputsapprover');
    bound = await keyOf(meter.token);
    unbound = await keyOf(meter.token);
    for (const content of [ANY, PEOPLE, REVISED, CAUSED]) {
      await post('/supervision-kinds', { project_id: projectId, content });
    }
  }, 60_000);

  test('the last reading of the revision it asks for', async () => {
    const { key } = await createServiceKey({
      adminToken,
      projectId,
      service: 'ci',
    });
    const content = conformanceKind('change-gate');
    await post('/supervision-kinds', { project_id: projectId, content });
    const { id } = await supervise('change-gate', {
      subject: SUBJECT,
      base: BASE,
      required: [],
      protected: [],
      floor: 0,
      limit: 3,
      evidence_within: 600,
      merge_within: 600,
      roles: {
        author: [{ type: 'service', id: 'author' }],
        owner: [admin],
        meter: [{ type: 'service', id: 'ci' }],
        merger: [{ type: 'service', id: 'merger' }],
        provisioner: [admin],
      },
    });
    const report = (changes: object) => {
      return measure(key, { subject: SUBJECT, name: 'ci.report', ...changes });
    };
    const readOfBase = async () => {
      const event = {
        type: 'break_glass',
        input: { revision: 'r2', note: 'now' },
      };
      const { inputs } = await post(`/supervisions/${id}/preview`, { event });
      const base = (inputs as Input[]).find(({ name }) => {
        return name === 'base';
      });
      const ids = base?.candidates.map(({ observation_id }) => {
        return observation_id;
      });
      return [base?.status, ids];
    };

    await report({ revision: BASE, value: { violations: [], score: 1 } });
    const last = await report({
      revision: BASE,
      value: { violations: [], score: 2 },
    });
    expect(await readOfBase()).toEqual(['ok', [last]]);
    const other = await report({
      revision: 'r2',
      value: { violations: [], score: 3 },
    });
    expect(await readOfBase()).toEqual(['ok', [last]]);

    await report({ withdraws: other });
    await report({ withdraws: last });
    expect(await readOfBase()).toEqual(['missing', [last]]);
  });

  test.each([
    ['of any revision', ANY],
    ['of a revision', REVISED],
  ])(
    'the last by its observer, %s, whatever another key of theirs says after',
    async (_, kind) => {
      const { id, level } = await shelf(kind, [bound.principal]);
      await level(bound.key, 8, { revision: BASE });
      const last = await level(bound.key, 9, { revision: BASE });
      await level(unbound.key, 1, { revision: BASE });
      expect(await decisionOf(id)).toEqual({
        reason: 'level_ok',
        chosen: [last],
      });
    }
  );

  test.each(['constructor', 'shelf'])('an input named %s', async (name) => {
    const text = JSON.stringify(ANY);
    const input = String((ANY.inputs as unknown as { name: string }[])[0].name);
    const content = JSON.parse(
      text
        .replaceAll(`inputs.${input}`, `inputs.${name}`)
        .replaceAll(`"needs":["${input}"]`, `"needs":["${name}"]`)
        .replace('level-any', `level-${name}`)
    );
    content.inputs[0].name = name;
    await post('/supervision-kinds', { project_id: projectId, content });
    const { id, level } = await shelf(content, [bound.principal]);
    const last = await level(bound.key, 9);
    expect(await decisionOf(id)).toEqual({
      reason: 'level_ok',
      chosen: [last],
    });
  });

  test('no action on one observer while another, later, says otherwise', async () => {
    const { id, level } = await shelf(ANY, [approver.user, bound.principal]);
    await level(approver.token, 1);
    const last = await level(bound.key, 9);
    await level(unbound.key, 9);
    expect(await decisionOf(id)).toEqual({
      reason: 'level_ok',
      chosen: [last],
    });
  });

  test('the last by a person, whatever an OAuth token of theirs says after', async () => {
    const { id, level } = await shelf(PEOPLE, [meter.user]);
    const last = await level(meter.token, 9);
    const delegated = signToken({
      typ: 'oauth',
      claims: {
        publicId: meter.user.id,
        role: 'user',
        prj: projectId,
        scope: 'observations:CreateObservation',
      },
      expiresInSeconds: 60,
    });
    await level(delegated, 1);
    expect(await decisionOf(id)).toEqual({
      reason: 'level_ok',
      chosen: [last],
    });
  });

  test('who is bound by a type and an id is nobody whose name only reads the same', async () => {
    const name = unique('issuer');
    const issuer = { name, project_id: projectId, trusted_issuer: true };
    const { key } = await post('/api-keys', issuer);
    const tokenOf = async (principal: Named): Promise<string> => {
      return (await post('/iam/tokens', { principal }, key)).token;
    };
    const user = { type: 'user', id: 'store 7' };
    const { id, level } = await shelf(ANY, [
      user,
      { type: 'oauth_grant store', id: '7' },
    ]);
    const last = await level(await tokenOf(user), 9);
    await level(await tokenOf({ type: 'oauth_grant', id: 'store 7' }), 1);
    expect(await decisionOf(id)).toEqual({
      reason: 'level_ok',
      chosen: [last],
    });
  });

  test('one of a subject longer than any reading has is not supervised', async () => {
    const key = 'level-depot';
    const content = { ...conformanceKind('level'), key } as unknown as Kind;
    Object.assign(Object(content.config.properties), {
      depot: { type: 'string' },
    });
    content.inputs[0].observation.subject = { var: 'config.depot' };
    await post('/supervision-kinds', { project_id: projectId, content });
    const shelf = levelConfig({ subject: unique('store'), person: admin });
    const { status, body } = await authenticatedTestClient(adminToken)
      .post('/api/v1/supervisions')
      .send({
        project_id: projectId,
        kind: { key, version: 1 },
        config: { ...shelf, depot: 's'.repeat(513) },
      });
    expect({ status, ...body.error }).toMatchObject({
      status: 422,
      code: 'SUPERVISION_CONFIG_INVALID',
      meta: { problems: [{ path: '/inputs/0/observation/subject' }] },
    });
  });

  test('more streams than an input holds are no reading, and are said to be', async () => {
    const { id, level } = await shelf(ANY, [bound.principal]);
    await crowd(await level(bound.key, 1), new Date().toISOString());
    expect(await decisionOf(id)).toEqual({
      reason: 'candidates_exceeded',
      chosen: [],
    });
  });

  test('what was recorded before the opening crowds out nothing after it', async () => {
    const { id, level } = await shelf(ANY, [bound.principal]);
    const last = await level(bound.key, 9);
    await crowd(last, '2020-01-01T00:00:00.000Z');
    expect(await decisionOf(id)).toEqual({
      reason: 'level_ok',
      chosen: [last],
    });
  });

  test('what was observed before the last settle crowds out nothing after it', async () => {
    const { id, level } = await shelf(ANY, [bound.principal], {
      correct_within: 1,
    });
    const before = await level(bound.key, 1);
    expect((await decisionOf(id)).reason).toBe('limit_reached');
    const expected_generation = await pollFor({
      read: async () => {
        return (await sendAsHost({ id })).record.record;
      },
      pick: ({ decision, generation }) => {
        return decision.reason === 'correction_overdue'
          ? generation
          : undefined;
      },
    });
    const input = { outcome: 'cancelled', note: 'the supplier closed' };
    const event = { id: unique('event'), type: 'settle', input };
    const { record } = await post(`/supervisions/${id}/events`, {
      event,
      expected_generation,
    });
    const last = await level(bound.key, 9, {
      observed_at: record.record.evaluated_at,
    });
    await crowd(before, new Date().toISOString());
    expect(await decisionOf(id)).toEqual({
      reason: 'level_ok',
      chosen: [last],
    });
  });

  test('a withdrawal by another key of the observer ends the reading', async () => {
    const { id, level } = await shelf(ANY, [bound.principal]);
    const withdraws = await level(bound.key, 9);
    await level(unbound.key, 9, { value: undefined, withdraws });
    expect(await decisionOf(id)).toEqual({ reason: 'no_reading', chosen: [] });
  });

  test('a value its input lets not in is invalid, and measures nothing', async () => {
    const { id, level } = await shelf(ANY, [bound.principal]);
    const wrong = await level(bound.key, 9, { value: 'not a count' });
    const { record } = (await sendAsHost({ id })).record;
    expect(record.decision.reason).toBe('no_reading');
    expect(record.inputs[0]).toMatchObject({
      status: 'invalid',
      chosen: [wrong],
    });
  });

  test('the confirmation of an effect outlives any reading without the cause', async () => {
    const { id, subject } = await supervise(String(CAUSED.key), {
      subject: unique('repo'),
      n: 1,
      ttl: 3600,
      confirm_within: 3600,
      roles: {
        proposer: [admin],
        approver: [approver.user],
        executor: [{ type: 'service', id: 'merger' }],
        meter: [meter.user],
        provisioner: [admin],
      },
    });
    const send = (type: string, input: object, token: string) => {
      const event = { id: unique('event'), type, input };
      const expected_generation = type === 'propose' ? 0 : 1;
      const body = { event, expected_generation };
      return post(`/supervisions/${id}/events`, body, token);
    };
    await send('propose', { change: 'one' }, adminToken);
    await send('approve', { proposal: 1 }, approver.token);

    const effect = {
      subject,
      name: 'change.applied',
      value: { applied: true },
    };
    const causation = `supervision:${id}:2`;
    const seen = await measure(meter.token, { ...effect, causation });
    await measure(unbound.key, effect);
    await crowd(seen, new Date().toISOString());
    expect(await decisionOf(id)).toEqual({
      reason: 'executed',
      chosen: [seen],
    });
    const { body } = await authenticatedTestClient(adminToken).get(
      `/api/v1/supervisions/${id}/audit`
    );
    expect(body).toMatchObject({ verified: true });
  });
});
