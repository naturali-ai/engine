import type { JsonObject } from '@naturali/control';
import { signToken } from 'src/lib/signedTokens';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import {
  conformanceKind,
  createServiceKey,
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
  const { name, key, takes, revision } = args;
  const kind = conformanceKind(name) as JsonObject & {
    roles: JsonObject;
    inputs: { observation: JsonObject }[];
  };
  const [input] = kind.inputs;
  const observation = {
    ...input.observation,
    ...(revision === undefined ? {} : { revision }),
  };
  const meter = {
    class: 'observer',
    ...(takes ? { principal_kind: takes } : {}),
  };
  return {
    ...kind,
    key,
    roles: { ...kind.roles, meter },
    inputs: [{ ...input, observation }],
  };
};

const ANY = kindOf({ name: 'restock', key: 'restock-any' });
const PEOPLE = kindOf({
  name: 'restock',
  key: 'restock-people',
  takes: ['human'],
});
const REVISED = kindOf({
  name: 'restock',
  key: 'restock-revised',
  revision: BASE,
});
const CAUSED = kindOf({
  name: 'four-eyes',
  key: 'four-eyes-people',
  takes: ['human'],
});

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

  /** Restocks below 5, by what `meters` say. */
  const restock = async (kind: JsonObject, meters: Named[]) => {
    const { id, subject } = await supervise(String(kind.key), {
      subject: unique('store'),
      min: 5,
      restock_level: 10,
      target: 20,
      lead_time: 3600,
      max_silence: 600,
      roles: {
        meter: meters,
        buyer: [{ type: 'service', id: 'buyer' }],
        reviewer: [admin],
        provisioner: [admin],
      },
    });
    const level = (token: string, qty: number, changes: object = {}) => {
      const reading = { subject, name: 'stock.level', value: { qty } };
      return measure(token, { ...reading, ...changes });
    };
    return { id, level };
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

    await report({ revision: BASE, value: 1 });
    const last = await report({ revision: BASE, value: 2 });
    expect(await readOfBase()).toEqual(['ok', [last]]);
    const other = await report({ revision: 'r2', value: 3 });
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
      const { id, level } = await restock(kind, [bound.principal]);
      await level(bound.key, 8, { revision: BASE });
      const last = await level(bound.key, 9, { revision: BASE });
      await level(unbound.key, 1, { revision: BASE });
      expect(await decisionOf(id)).toEqual({
        reason: 'level_ok',
        chosen: [last],
      });
    }
  );

  test('no action on one observer while another, later, says otherwise', async () => {
    const { id, level } = await restock(ANY, [approver.user, bound.principal]);
    await level(approver.token, 1);
    const last = await level(bound.key, 9);
    await level(unbound.key, 9);
    expect(await decisionOf(id)).toEqual({
      reason: 'level_ok',
      chosen: [last],
    });
  });

  test('the last by a person, whatever an OAuth token of theirs says after', async () => {
    const { id, level } = await restock(PEOPLE, [meter.user]);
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
    const { id, level } = await restock(ANY, [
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

  test('a withdrawal by another key of the observer ends the reading', async () => {
    const { id, level } = await restock(ANY, [bound.principal]);
    const withdraws = await level(bound.key, 9);
    await level(unbound.key, 9, { value: undefined, withdraws });
    expect(await decisionOf(id)).toEqual({ reason: 'no_reading', chosen: [] });
  });

  test('the confirmation of an effect outlives a reading by a key of who confirmed it', async () => {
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

    const effect = { subject, name: 'change.applied', value: true };
    const causation = `supervision:${id}:2`;
    const seen = await measure(meter.token, { ...effect, causation });
    await measure(unbound.key, effect);
    expect(await decisionOf(id)).toEqual({
      reason: 'executed',
      chosen: [seen],
    });
  });
});
