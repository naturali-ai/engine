import crypto from 'node:crypto';

import {
  createProjectPolicy,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * `actor_auth_static_code` declared in a template: its `code` arrives through
 * a `no_echo` parameter and is never stored on the formation or read back.
 */

const AUDIENCE = 'https://app.example.com';
const SAVED_KEY = process.env.TOOL_ASSERTION_PRIVATE_KEY;

let setup: { adminToken: string; projectId: string };
let tokenPolicy: string;

const api = () => {
  return authenticatedTestClient(setup.adminToken);
};

const randomCode = (): string => {
  return crypto.randomInt(100_000, 1_000_000).toString();
};

const address = () => {
  return `formation-${crypto.randomUUID()}@example.com`;
};

const template = (properties: Record<string, unknown> = {}) => {
  return {
    parameters: { ReviewCode: { type: 'string', no_echo: true } },
    resources: {
      Review: {
        type: 'actor_auth_static_code',
        properties: { code: { param: 'ReviewCode' }, ...properties },
      },
    },
  };
};

const deploy = (email: string, code: string) => {
  return api()
    .post('/api/v1/formations')
    .send({
      project_id: setup.projectId,
      name: `static-${crypto.randomUUID()}`,
      parameters: { ReviewCode: code },
      template: template({ email }),
    });
};

const staticCodeId = (formation: {
  resources: { logical_id: string; physical_resource_id: string }[];
}) => {
  const found = formation.resources.find((resource) => {
    return resource.logical_id === 'Review';
  });
  if (!found) throw new Error('no Review resource');
  return found.physical_resource_id;
};

/** Asks for a code for `email` and verifies it with `code`. */
const signIn = async (email: string, code: string) => {
  const sent = await api()
    .post('/api/v1/actor-auth/code')
    .send({ project_id: setup.projectId, email });
  expect(sent.status).toBe(204);
  return api()
    .post('/api/v1/actor-auth/code/verify')
    .send({
      project_id: setup.projectId,
      email,
      code,
      audience: AUDIENCE,
      policy_ids: [tokenPolicy],
    });
};

beforeAll(async () => {
  setup = await setupProjectWithUsers({
    prefix: 'fmstatic',
    policyActions: [],
    createNoPermUser: false,
  });
  tokenPolicy = await createProjectPolicy({
    adminToken: setup.adminToken,
    projectId: setup.projectId,
    actions: ['actors:GetActor'],
  });
  process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
});

afterAll(() => {
  if (SAVED_KEY === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
  else process.env.TOOL_ASSERTION_PRIVATE_KEY = SAVED_KEY;
});

describe('actor_auth_static_code formation resource', () => {
  test('a deploy creates the static code, and the address signs in with it', async () => {
    const email = address();
    const code = randomCode();

    const res = await deploy(email, code);

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
    const read = await api().get(
      `/api/v1/actor-auth/static-codes/${staticCodeId(res.body)}`
    );
    expect(read.body).toMatchObject({ email, expires_at: null });
    expect((await signIn(email, code)).status).toBe(201);
  });

  test('the code is in no formation response', async () => {
    const code = randomCode();
    const res = await deploy(address(), code);
    const read = await api().get(`/api/v1/formations/${res.body.id}`);
    const events = await api().get(`/api/v1/formations/${res.body.id}/events`);

    expect(JSON.stringify([res.body, read.body, events.body])).not.toContain(
      code
    );
  });

  test('an update re-sends the code and changes it in place', async () => {
    const email = address();
    const created = await deploy(email, randomCode());
    const code = randomCode();

    const updated = await api()
      .put(`/api/v1/formations/${created.body.id}`)
      .send({
        parameters: { ReviewCode: code },
        template: template({
          email,
          expires_at: '2099-01-01T00:00:00.000Z',
        }),
      });

    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('active');
    expect(staticCodeId(updated.body)).toBe(staticCodeId(created.body));
    const read = await api().get(
      `/api/v1/actor-auth/static-codes/${staticCodeId(created.body)}`
    );
    expect(read.body.expires_at).toBe('2099-01-01T00:00:00.000Z');
    expect((await signIn(email, code)).status).toBe(201);
  });

  test('deleting the formation deletes the static code', async () => {
    const created = await deploy(address(), randomCode());

    const removed = await api().delete(`/api/v1/formations/${created.body.id}`);
    const read = await api().get(
      `/api/v1/actor-auth/static-codes/${staticCodeId(created.body)}`
    );

    expect(removed.status).toBe(200);
    expect(read.status).toBe(404);
  });

  test('validation refuses a code that is not six digits, on its path', async () => {
    const res = await api()
      .post('/api/v1/formations/validate')
      .send({
        template: {
          resources: {
            Review: {
              type: 'actor_auth_static_code',
              properties: { email: address(), code: '12' },
            },
          },
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(false);
    expect(
      res.body.errors.map((error: { path: string }) => {
        return error.path;
      })
    ).toContain('resources.Review.properties.code');
  });
});
