import { db } from 'src/db';

import { createScopedPrincipal } from '../../fixtures/bootstrap';
import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';
import { authenticatedTestClient, testClient } from '../../testClient';

const ADDRESSES = '/api/v1/addresses';

describe('Addresses API', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let project: Awaited<ReturnType<typeof setupChannelProject>>;
  let agentId: string;
  let sequence = 0;

  const nextIdentifier = () => {
    sequence += 1;
    return `telegram:dm:${sequence}`;
  };

  const create = (body: Record<string, unknown> = {}) => {
    return project.admin.post(ADDRESSES).send({
      project_id: project.projectId,
      identifier: nextIdentifier(),
      ...body,
    });
  };

  const createActor = () => {
    sequence += 1;
    return project.post('/api/v1/actors', {
      project_id: project.projectId,
      name: `person-${sequence}`,
    });
  };

  const dbIdOf = async (args: { publicId: string }): Promise<number> => {
    const actor = await db.Actor.findOne({ where: args, rejectOnEmpty: true });
    return actor.id as number;
  };

  /**
   * An open conversation as a message leaves one: a session that carries its
   * channel and address, and the provider's event and answer it stored.
   */
  const openConversation = async (args: {
    channelId: string;
    addressId: string;
    /** The actor minted for it; none when the address has one of its own. */
    mintedActorId?: string;
  }) => {
    const channel = await db.Channel.findOne({
      where: { publicId: args.channelId },
      rejectOnEmpty: true,
    });
    const address = await db.Address.findOne({
      where: { publicId: args.addressId },
      rejectOnEmpty: true,
    });
    const sessionId = await project.post('/api/v1/sessions', {
      agent_id: agentId,
    });
    await db.Session.update(
      { systemTags: { channel: args.channelId, address: args.addressId } },
      { where: { publicId: sessionId } }
    );
    const common = {
      channelId: channel.id,
      addressId: address.id,
    };
    sequence += 1;
    await db.ChannelConversation.create({
      ...common,
      agentPublicId: agentId,
      actorId:
        args.mintedActorId === undefined
          ? null
          : await dbIdOf({ publicId: args.mintedActorId }),
    });
    await db.ChannelInbound.create({
      ...common,
      dedupeKey: String(sequence),
      raw: { text: 'what the person wrote' },
      status: 'completed',
    });
    return sessionId;
  };

  const storedOf = async (addressId: string): Promise<number> => {
    const address = await db.Address.findOne({
      where: { publicId: addressId },
      paranoid: false,
    });
    const where = { addressId: address?.id ?? 0 };
    return (
      (await db.ChannelConversation.count({ where })) +
      (await db.ChannelInbound.count({ where })) +
      (await db.ChannelDelivery.count({ where }))
    );
  };

  const statusOf = async (path: string): Promise<number> => {
    return (await project.admin.get(path)).status;
  };

  beforeAll(async () => {
    kinds = connectFixtureKinds();
    project = await setupChannelProject({
      prefix: 'addresses',
      policyActions: [
        'addresses:ListAddresses',
        'addresses:GetAddress',
        'addresses:CreateAddress',
        'addresses:UpdateAddress',
      ],
    });
    agentId = await project.createActingAgent();
  });

  afterAll(() => {
    kinds.disconnect();
  });

  describe('POST /addresses', () => {
    test('creates one that decides nothing of its own', async () => {
      const res = await create({ display_name: 'Ana' });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        project_id: project.projectId,
        kind: 'telegram',
        display_name: 'Ana',
        actor_id: null,
        action: null,
        agent_id: null,
        warnings: [],
        last_message_at: null,
      });
      expect(res.body.id).toMatch(/^addr_/);
    });

    test('answers the one already there, unchanged', async () => {
      const identifier = nextIdentifier();
      const first = await create({ identifier, display_name: 'Ana' });
      const second = await create({ identifier, display_name: 'Bia' });

      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
    });

    test('two at once make one', async () => {
      const identifier = nextIdentifier();
      const both = await Promise.all([
        create({ identifier }),
        create({ identifier }),
      ]);

      expect(
        both
          .map(({ status }) => {
            return status;
          })
          .sort()
      ).toEqual([200, 201]);
      expect(both[0].body.id).toBe(both[1].body.id);
    });

    test.each([
      'pigeon:dm:1',
      'telegram:dm:-1',
      'telegram:dm:abc',
      'telegram:room:1',
      'telegram:1',
      'slack:dm:U1',
    ])('refuses %s, which no message would ever carry', async (identifier) => {
      const res = await create({ identifier });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        meta: { field: 'identifier' },
      });
    });

    test('takes an action, its writer held to the agent', async () => {
      const body = { action: 'agent', agent_id: agentId };
      const res = await create(body);
      const refused = await authenticatedTestClient(project.userToken)
        .post(ADDRESSES)
        .send({
          project_id: project.projectId,
          identifier: nextIdentifier(),
          ...body,
        });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject(body);
      expect(refused.status).toBe(403);
      expect(refused.body.error.meta.action).toBe(
        'agents:CreateAgentGeneration'
      );
    });

    test('is 401 without a credential and 403 without the action', async () => {
      const body = {
        project_id: project.projectId,
        identifier: nextIdentifier(),
      };
      const res = await authenticatedTestClient(project.noPermToken)
        .post(ADDRESSES)
        .send(body);

      expect((await testClient.post(ADDRESSES).send(body)).status).toBe(401);
      expect(res.status).toBe(403);
    });
  });

  describe('the actor an address speaks as', () => {
    test('is the project’s own, and finds the address', async () => {
      const actorId = await createActor();
      const { body } = await create({ actor_id: actorId });
      const byActor = await project.admin.get(
        `${ADDRESSES}?project_id=${project.projectId}&actor_id=${actorId}`
      );
      const byIdentifier = await project.admin.get(
        `${ADDRESSES}?project_id=${project.projectId}&identifier=${body.identifier}`
      );

      expect(body.actor_id).toBe(actorId);
      for (const list of [byActor, byIdentifier]) {
        expect(list.status).toBe(200);
        expect(list.body.data).toEqual([body]);
      }
    });

    test('is refused when the project does not have it', async () => {
      const res = await create({ actor_id: 'actor_missing' });

      expect(res.body.error.code).toBe('ACTOR_NOT_FOUND');
      expect(await db.Address.count()).toBeGreaterThan(0);
    });

    test('is refused when it was minted for another address', async () => {
      const actorId = await createActor();
      const { body } = await create();
      await db.Address.update(
        { actorId: await dbIdOf({ publicId: actorId }) },
        { where: { publicId: body.id } }
      );
      const res = await create({ actor_id: actorId });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ACTOR_MINTED_FOR_ADDRESS');
    });

    test('replaced, erases what the address said as the last one', async () => {
      const first = await createActor();
      const minted = await createActor();
      const channelId = await project.createTelegramChannel({ agentId });
      const { body } = await create({ actor_id: first });
      const sessionId = await openConversation({
        channelId,
        addressId: body.id,
        mintedActorId: minted,
      });
      const res = await project.admin
        .patch(`${ADDRESSES}/${body.id}`)
        .send({ actor_id: await createActor() });

      expect(res.status).toBe(200);
      expect(await storedOf(body.id)).toBe(0);
      expect(await statusOf(`/api/v1/sessions/${sessionId}`)).toBe(404);
      expect(await statusOf(`/api/v1/actors/${minted}`)).toBe(404);
      expect(await statusOf(`/api/v1/actors/${first}`)).toBe(200);
    });
  });

  describe('PATCH /addresses/{address_id}', () => {
    test('null returns the decision to the channel', async () => {
      const { body } = await create({ action: 'agent', agent_id: agentId });
      const res = await project.admin
        .patch(`${ADDRESSES}/${body.id}`)
        .send({ action: null });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ action: null, agent_id: null });
    });

    test('a field alone changes the stored action', async () => {
      const { body } = await create({ action: 'message', text: 'Hi' });
      const res = await project.admin
        .patch(`${ADDRESSES}/${body.id}`)
        .send({ text: 'Hello', display_name: 'Bia' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        action: 'message',
        text: 'Hello',
        display_name: 'Bia',
      });
    });
  });

  test('GET lists and reads only what the caller’s project holds', async () => {
    const own = (await create()).body.id;
    const foreign = (await create({ project_id: project.otherProjectId })).body
      .id;
    const token = await createScopedPrincipal({
      adminToken: project.adminToken,
      projectId: project.projectId,
      username: 'addressesscoped',
      actions: ['addresses:ListAddresses', 'addresses:GetAddress'],
    });
    const scoped = authenticatedTestClient(token);
    const list = await scoped.get(`${ADDRESSES}?limit=100`);
    const ids = list.body.data.map((address: { id: string }) => {
      return address.id;
    });

    expect(ids).toContain(own);
    expect(ids).not.toContain(foreign);
    expect((await scoped.get(`${ADDRESSES}/${foreign}`)).status).toBe(404);
    expect((await scoped.get(`${ADDRESSES}/${own}`)).status).toBe(200);
  });

  describe('erasing what a person said', () => {
    const conversation = async (
      args: { bound?: boolean } = {}
    ): Promise<{
      actorId: string;
      addressId: string;
      channelId: string;
      sessionId: string;
    }> => {
      const actorId = await createActor();
      const channelId = await project.createTelegramChannel({ agentId });
      const { body } = await create(
        args.bound === false ? {} : { actor_id: actorId }
      );
      const minted = await createActor();
      const sessionId = await openConversation({
        channelId,
        addressId: body.id,
        mintedActorId: args.bound === false ? minted : undefined,
      });
      return {
        actorId: args.bound === false ? minted : actorId,
        addressId: body.id,
        channelId,
        sessionId,
      };
    };

    test('deleting the address takes its conversations and minted actor', async () => {
      const held = await conversation({ bound: false });
      const res = await project.admin.delete(`${ADDRESSES}/${held.addressId}`);

      expect(res.status).toBe(204);
      expect(await storedOf(held.addressId)).toBe(0);
      expect(await statusOf(`${ADDRESSES}/${held.addressId}`)).toBe(404);
      expect(await statusOf(`/api/v1/sessions/${held.sessionId}`)).toBe(404);
      expect(await statusOf(`/api/v1/actors/${held.actorId}`)).toBe(404);
      expect(await statusOf(`/api/v1/channels/${held.channelId}`)).toBe(200);
    });

    test('deleting the channel takes them and leaves the address', async () => {
      const held = await conversation({ bound: false });
      const res = await project.admin.delete(
        `/api/v1/channels/${held.channelId}`
      );

      expect(res.status).toBe(204);
      expect(await storedOf(held.addressId)).toBe(0);
      expect(await statusOf(`/api/v1/sessions/${held.sessionId}`)).toBe(404);
      expect(await statusOf(`/api/v1/actors/${held.actorId}`)).toBe(404);
      expect(await statusOf(`${ADDRESSES}/${held.addressId}`)).toBe(200);
    });

    test('deleting the actor takes its address and says so', async () => {
      const held = await conversation();
      const res = await project.admin.delete(`/api/v1/actors/${held.actorId}`);

      expect(res.status).toBe(200);
      expect(res.body.removed).toMatchObject({
        addresses: 1,
        channel_conversations: 1,
      });
      expect(await storedOf(held.addressId)).toBe(0);
      expect(await statusOf(`${ADDRESSES}/${held.addressId}`)).toBe(404);
      expect(await statusOf(`/api/v1/sessions/${held.sessionId}`)).toBe(404);
    });
  });
});
