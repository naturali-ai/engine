import { db } from 'src/db';

import { createProjectPolicy } from '../../fixtures/bootstrap';
import { LINK_ROUTE, startLinkFlow } from '../../fixtures/channels/linkFlow';
import { pollGet } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * A server that has authenticated a person acts for them on its project's key,
 * naming their actor in `X-Naturali-Engine-Actor-Id`: the request serves that
 * actor as one on the actor's own token does.
 */

const HEADER = 'X-Naturali-Engine-Actor-Id';

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let projectId: string;
let channelId: string;
let projectKey: string;
let ana: string;
let bia: string;

const admin = () => {
  return link.flow.project.admin;
};

const createKey = async (body: Record<string, unknown>): Promise<string> => {
  const res = await admin()
    .post('/api/v1/api-keys')
    .send({ name: 'k', ...body });
  expect(res.status).toBe(201);
  return res.body.key;
};

const policyOf = (actions: string[]): Promise<string> => {
  return createProjectPolicy({
    adminToken: link.flow.project.adminToken,
    projectId,
    actions,
  });
};

const askCode = (args: { credential: string; actorId: string }) => {
  return authenticatedTestClient(args.credential)
    .post(LINK_ROUTE)
    .set(HEADER, args.actorId)
    .send({ channel_id: channelId });
};

const refusal = (res: Awaited<ReturnType<typeof askCode>>) => {
  const { code, meta } = res.body.error;
  return { status: res.status, code, reason: meta?.reason };
};

beforeAll(async () => {
  link = await startLinkFlow({ prefix: 'actorheader' });
  ({ projectId } = link.flow.project);
  ({ channelId } = await link.startChat());
  projectKey = await createKey({ project_id: projectId });
  ana = await link.createActor();
  bia = await link.createActor();
});

afterAll(async () => {
  await link.stop();
});

describe('X-Naturali-Engine-Actor-Id', () => {
  test('a project key naming an actor asks a link code of theirs', async () => {
    const res = await askCode({ credential: projectKey, actorId: ana });

    expect(res.status).toBe(201);
    const actor = await db.Actor.findOne({ where: { publicId: ana } });
    expect(
      await db.ActorChannelLink.count({ where: { actorId: actor!.id } })
    ).toBe(1);
  });

  test('an IAM token the key issued names one too', async () => {
    const token = await authenticatedTestClient(projectKey)
      .post('/api/v1/iam/tokens')
      .send({ principal: { type: 'user', id: 'user_1' } });
    expect(token.status).toBe(201);

    const res = await askCode({ credential: token.body.token, actorId: ana });
    expect(res.status).toBe(201);
  });

  test('the key alone still serves no actor', async () => {
    const res = await authenticatedTestClient(projectKey)
      .post(LINK_ROUTE)
      .send({ channel_id: channelId });
    expect(res.body.error.code).toBe('SERVED_ACTOR_REQUIRED');
  });

  test('closes what is closed to a request serving an actor', async () => {
    const res = await authenticatedTestClient(projectKey)
      .get(`/api/v1/audit-log?project_id=${projectId}`)
      .set(HEADER, ana);
    expect(refusal(res)).toMatchObject({
      status: 403,
      code: 'SERVED_ACTOR_REFUSED',
    });
  });

  test('serves the actor through MCP too', async () => {
    const call = (serves: Record<string, string>) => {
      return authenticatedTestClient(projectKey)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set(serves)
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'call',
            arguments: { name: 'get-actor', arguments: { actor_id: bia } },
          },
        });
    };

    expect((await call({})).text).toContain(bia);
    const served = await call({ [HEADER]: ana });
    expect(served.text).toContain('RESOURCE_NOT_FOUND');
  });

  test('is refused to a key that may not mint the actor’s token', async () => {
    const credential = await createKey({
      project_id: projectId,
      policy_ids: [await policyOf(['actor-auth:CreateActorChannelLinkCode'])],
    });
    const res = await askCode({ credential, actorId: ana });

    expect(refusal(res)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(res.body.error.meta).toMatchObject({
      action: 'actors:CreateActorToken',
      resource: `srn:project/${projectId}/actor/${ana}`,
    });
  });

  test('reaches only what the key itself may do', async () => {
    const credential = await createKey({
      project_id: projectId,
      policy_ids: [await policyOf(['actors:CreateActorToken'])],
    });
    expect(refusal(await askCode({ credential, actorId: ana }))).toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
  });

  test('is held to the project’s actor_policy_ids, as an actor token is', async () => {
    const capped = await admin()
      .patch(`/api/v1/projects/${projectId}`)
      .send({ actor_policy_ids: [await policyOf(['actors:GetActor'])] });
    expect(capped.status).toBe(200);
    try {
      expect(
        refusal(await askCode({ credential: projectKey, actorId: ana }))
      ).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    } finally {
      await admin()
        .patch(`/api/v1/projects/${projectId}`)
        .send({ actor_policy_ids: null });
    }
  });

  test('is refused on a credential of no one project', async () => {
    const credentials = [link.flow.project.adminToken, await createKey({})];
    for (const credential of credentials) {
      expect(refusal(await askCode({ credential, actorId: ana }))).toEqual({
        status: 400,
        code: 'ACTOR_HEADER_INVALID',
        reason: 'credential',
      });
    }
  });

  test('answers an actor of another project as one that does not exist', async () => {
    const other = await admin()
      .post('/api/v1/projects')
      .send({ name: `other ${Date.now()}` });
    const foreign = await admin()
      .post('/api/v1/actors')
      .send({ project_id: other.body.id, name: 'Foreign' });
    expect(foreign.status).toBe(201);

    for (const actorId of [foreign.body.id, 'actor_unknown', '']) {
      expect(
        refusal(await askCode({ credential: projectKey, actorId }))
      ).toEqual({
        status: 400,
        code: 'ACTOR_HEADER_INVALID',
        reason: 'actor',
      });
    }
  });

  test('beside an actor’s own token, names that actor only', async () => {
    const credential = await link.tokenOf(ana);

    expect((await askCode({ credential, actorId: ana })).status).toBe(201);
    expect(refusal(await askCode({ credential, actorId: bia }))).toMatchObject({
      status: 400,
      code: 'ACTOR_MISMATCH',
    });
  });

  test('mints no credential that would outlive the narrowing', async () => {
    const asAna = (path: string, body: object) => {
      return authenticatedTestClient(projectKey)
        .post(path)
        .set(HEADER, ana)
        .send(body);
    };
    const key = await asAna('/api/v1/api-keys', {
      name: 'wider',
      project_id: projectId,
    });
    const token = await asAna('/api/v1/iam/tokens', {});

    expect(key.status).toBe(403);
    expect(token.status).toBe(403);
  });

  test('the audit log names the key, and the actor it served', async () => {
    const renamed = await authenticatedTestClient(projectKey)
      .patch(`/api/v1/actors/${ana}`)
      .set(HEADER, ana)
      .send({ name: 'Ana renamed' });
    expect(renamed.status).toBe(200);

    const entries = await pollGet({
      token: link.flow.project.adminToken,
      path: `/api/v1/audit-log?project_id=${projectId}&action=actors:UpdateActor`,
      select: (body) => {
        return body.data as Array<Record<string, unknown>>;
      },
      predicate: (data) => {
        return data.length > 0;
      },
    });
    expect(entries[0]).toMatchObject({
      principal_type: 'api_key',
      on_behalf_of: { actor_id: ana, tool_id: null, generation_id: null },
    });
  });
});
