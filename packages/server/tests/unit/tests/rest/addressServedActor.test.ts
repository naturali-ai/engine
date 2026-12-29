import crypto from 'node:crypto';

import { createProjectPolicy } from '../../fixtures/bootstrap';
import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';
import { authenticatedTestClient } from '../../testClient';

/**
 * An actor access token reaches only its actor's addresses, and binds none:
 * a person binds their address by sending a link code from it.
 */

const ADDRESSES = '/api/v1/addresses';
const AUDIENCE = 'https://app.example.com';
const SAVED_ENV = ['TOOL_ASSERTION_PRIVATE_KEY', 'ACTOR_TOKEN_AUDIENCE'];

describe('Addresses of a request serving an actor', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let project: Awaited<ReturnType<typeof setupChannelProject>>;
  let actorX: string;
  let actorY: string;
  let tokenX: string;
  let sequence = 0;
  const saved = SAVED_ENV.map((name) => {
    return [name, process.env[name]] as const;
  });

  const as = () => {
    return authenticatedTestClient(tokenX);
  };

  /** An address the project credential creates, bound to `actorId`. */
  const createAddress = async (actorId?: string): Promise<string> => {
    sequence += 1;
    const res = await project.admin.post(ADDRESSES).send({
      project_id: project.projectId,
      identifier: `telegram:dm:${70_000 + sequence}`,
      ...(actorId && { actor_id: actorId }),
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createActor = (): Promise<string> => {
    sequence += 1;
    return project.post('/api/v1/actors', {
      project_id: project.projectId,
      name: `served-${sequence}`,
    });
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    kinds = connectFixtureKinds();
    project = await setupChannelProject({
      prefix: 'addressservedactor',
      policyActions: [],
    });
    actorX = await createActor();
    actorY = await createActor();
    const policyId = await createProjectPolicy({
      adminToken: project.adminToken,
      projectId: project.projectId,
      actions: [
        'addresses:ListAddresses',
        'addresses:GetAddress',
        'addresses:CreateAddress',
        'addresses:UpdateAddress',
        'addresses:DeleteAddress',
      ],
    });
    const token = await project.admin.post('/api/v1/actor-tokens').send({
      actor_id: actorX,
      audience: AUDIENCE,
      policy_ids: [policyId],
    });
    expect(token.status).toBe(201);
    tokenX = token.body.access_token;
  });

  afterAll(() => {
    kinds.disconnect();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  describe('GET /addresses', () => {
    test('without actor_id lists only its own', async () => {
      const mine = await createAddress(actorX);
      const theirs = await createAddress(actorY);
      const unbound = await createAddress();

      const res = await as()
        .get(ADDRESSES)
        .query({ project_id: project.projectId, limit: 100 });

      expect(res.status).toBe(200);
      const ids = res.body.data.map(({ id }: { id: string }) => {
        return id;
      });
      expect(ids).toContain(mine);
      expect(ids).not.toContain(theirs);
      expect(ids).not.toContain(unbound);
    });

    test("naming another actor's id is 400 ACTOR_MISMATCH", async () => {
      const res = await as()
        .get(ADDRESSES)
        .query({ project_id: project.projectId, actor_id: actorY });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
      expect(res.body.error.meta).toEqual({ actor_id: actorX });
    });
  });

  describe('GET /addresses/:address_id', () => {
    test('reads its own', async () => {
      const mine = await createAddress(actorX);

      const res = await as().get(`${ADDRESSES}/${mine}`);

      expect(res.status).toBe(200);
      expect(res.body.actor_id).toBe(actorX);
    });

    test("another actor's, or one of no actor, is 404", async () => {
      for (const id of [await createAddress(actorY), await createAddress()]) {
        const res = await as().get(`${ADDRESSES}/${id}`);

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
      }
    });
  });

  describe('PATCH /addresses/:address_id', () => {
    test('changes its own display_name', async () => {
      const mine = await createAddress(actorX);

      const res = await as()
        .patch(`${ADDRESSES}/${mine}`)
        .send({ display_name: 'Ana' });

      expect(res.status).toBe(200);
      expect(res.body.display_name).toBe('Ana');
    });

    test("another actor's, or one of no actor, is 404", async () => {
      for (const id of [await createAddress(actorY), await createAddress()]) {
        const res = await as()
          .patch(`${ADDRESSES}/${id}`)
          .send({ display_name: 'Ana' });

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
      }
      const theirs = await project.admin.get(
        `${ADDRESSES}?actor_id=${actorY}&project_id=${project.projectId}`
      );
      expect(
        theirs.body.data.map(({ display_name }: { display_name: unknown }) => {
          return display_name;
        })
      ).not.toContain('Ana');
    });

    test('setting actor_id is 403 ADDRESS_LINK_REQUIRED', async () => {
      const mine = await createAddress(actorX);

      for (const actorId of [actorX, actorY, null]) {
        const res = await as()
          .patch(`${ADDRESSES}/${mine}`)
          .send({ actor_id: actorId });

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('ADDRESS_LINK_REQUIRED');
      }
      const read = await project.admin.get(`${ADDRESSES}/${mine}`);
      expect(read.body.actor_id).toBe(actorX);
    });
  });

  describe('DELETE /addresses/:address_id', () => {
    test("another actor's, or one of no actor, is 404", async () => {
      for (const id of [await createAddress(actorY), await createAddress()]) {
        const res = await as().delete(`${ADDRESSES}/${id}`);

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
        expect((await project.admin.get(`${ADDRESSES}/${id}`)).status).toBe(
          200
        );
      }
    });
  });

  describe('POST /addresses', () => {
    test('is 403 ADDRESS_LINK_REQUIRED, for an address there or not', async () => {
      const theirs = await project.admin.get(
        `${ADDRESSES}/${await createAddress(actorY)}`
      );
      for (const body of [
        { identifier: theirs.body.identifier },
        { identifier: 'telegram:dm:79999', actor_id: actorX },
      ]) {
        const res = await as()
          .post(ADDRESSES)
          .send({ project_id: project.projectId, ...body });

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('ADDRESS_LINK_REQUIRED');
        expect(res.body.error.meta).toBeUndefined();
      }
    });
  });
});
