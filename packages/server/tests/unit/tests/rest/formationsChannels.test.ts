import { db } from 'src/db';

import {
  connectFixtureKinds,
  setupChannelProject,
  TELEGRAM_SECRET,
} from '../../fixtures/channels/connectedKinds';

/**
 * The `channel` formation type: a template declares a channel with the fields
 * its create route takes, and a ledger row naming a channel a deployment's own
 * type deployed is this type's from then on.
 */

type Properties = Record<string, unknown>;

describe('The channel formation type', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let project: Awaited<ReturnType<typeof setupChannelProject>>;
  let agentId: string;
  let aiProviderId: string;
  let counter = 0;

  beforeAll(async () => {
    kinds = connectFixtureKinds();
    project = await setupChannelProject({
      prefix: 'fmchannel',
      policyActions: ['formations:*', 'channels:*'],
    });
    agentId = await project.createAgent();
    const agent = await project.admin.get(`/api/v1/agents/${agentId}`);
    aiProviderId = agent.body.ai_provider_id;
  });

  beforeEach(() => {
    kinds.requests.length = 0;
  });

  afterAll(() => {
    kinds.disconnect();
  });

  const line = (over: Properties = {}): Properties => {
    counter += 1;
    return {
      kind: 'telegram',
      credentials: { bot_token: `${8000 + counter}:${TELEGRAM_SECRET}` },
      default: { action: 'agent', agent_id: agentId },
      ...over,
    };
  };

  const templateOf = (properties: Properties) => {
    return { resources: { Line: { type: 'channel', properties } } };
  };

  const deploy = async (properties: Properties) => {
    counter += 1;
    const res = await project.admin.post('/api/v1/formations').send({
      project_id: project.projectId,
      name: `fm-channel-${counter}`,
      template: templateOf(properties),
    });
    expect(res.body.error).toBeNull();
    expect(res.body.status).toBe('active');
    return {
      formationId: res.body.id as string,
      channelId: res.body.resources[0].physical_resource_id as string,
    };
  };

  const plan = async (formationId: string, properties: Properties) => {
    const res = await project.admin.post('/api/v1/formations/plan').send({
      project_id: project.projectId,
      formation_id: formationId,
      template: templateOf(properties),
    });
    expect(res.status).toBe(200);
    return res.body.changes[0];
  };

  const update = (formationId: string, properties: Properties) => {
    return project.admin
      .put(`/api/v1/formations/${formationId}`)
      .send({ template: templateOf(properties) });
  };

  const validate = async (properties: Properties) => {
    const res = await project.admin.post('/api/v1/formations/validate').send({
      template: templateOf(properties),
    });
    return res.body.errors as { path: string; message: string }[];
  };

  test('deploys, reads back, updates and tears down a channel', async () => {
    const declared = line({
      active: false,
      max_context_messages: 12,
      session_inactivity_ttl_seconds: 600,
      config: { username: 'declared' },
      default: {
        action: 'message',
        text: 'Closed.',
        on_error_text: 'Sorry.',
        refusal_texts: {
          unpayable: 'Add credit.',
          unlinked: 'Link this chat.',
        },
      },
    });
    const { formationId, channelId } = await deploy(declared);

    const read = await project.admin.get(`/api/v1/channels/${channelId}`);
    expect(read.body).toMatchObject({
      kind: 'telegram',
      active: false,
      has_credential: true,
      max_context_messages: 12,
      session_inactivity_ttl_seconds: 600,
      default: {
        action: 'message',
        text: 'Closed.',
        on_error_text: 'Sorry.',
        refusal_texts: {
          unpayable: 'Add credit.',
          unlinked: 'Link this chat.',
        },
      },
    });

    const settled = await plan(formationId, declared);
    expect(settled.action).toBe('no_change');
    expect(settled.diff.current).toMatchObject({
      kind: 'telegram',
      active: false,
      max_context_messages: 12,
    });
    expect(JSON.stringify(settled)).not.toContain(TELEGRAM_SECRET);

    const { max_context_messages: _dropped, ...rest } = declared;
    const updated = await update(formationId, { ...rest, active: true });
    expect(updated.body.error).toBeNull();
    const after = await project.admin.get(`/api/v1/channels/${channelId}`);
    expect(after.body).toMatchObject({
      active: true,
      max_context_messages: null,
    });

    const removed = await project.admin.delete(
      `/api/v1/formations/${formationId}`
    );
    expect(removed.status).toBe(200);
    const gone = await project.admin.get(`/api/v1/channels/${channelId}`);
    expect(gone.status).toBe(404);
  });

  test('neither an omitted default nor what the provider adds to config is drift', async () => {
    const declared = line({
      config: { joins_groups: true },
      default: { action: 'message', text: 'Closed.' },
    });
    const { formationId, channelId } = await deploy(declared);
    expect(await plan(formationId, declared)).toMatchObject({
      action: 'no_change',
      drifted: false,
    });

    await project.admin
      .patch(`/api/v1/channels/${channelId}`)
      .send({ default: { action: 'silence' } });
    expect(await plan(formationId, declared)).toMatchObject({
      action: 'no_change',
      drifted: true,
    });
  });

  test('a template that leaves `active` out keeps a disabled channel disabled', async () => {
    const declared = line();
    const { formationId, channelId } = await deploy(declared);
    await project.admin
      .patch(`/api/v1/channels/${channelId}`)
      .send({ active: false });

    const res = await update(formationId, {
      ...declared,
      session_inactivity_ttl_seconds: 60,
    });
    expect(res.body.error).toBeNull();
    const read = await project.admin.get(`/api/v1/channels/${channelId}`);
    expect(read.body).toMatchObject({
      active: false,
      session_inactivity_ttl_seconds: 60,
    });
  });

  test('refuses another kind on a deployed channel', async () => {
    const declared = line();
    const { formationId } = await deploy(declared);
    const res = await update(formationId, {
      ...declared,
      kind: 'slack',
    });
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(res.body)).toContain('`kind` is fixed');
  });

  test.each<[string, Properties, string]>([
    ['no default', { default: undefined }, 'default'],
    ['an unknown kind', { kind: 'pigeon' }, 'kind'],
    ['an unknown field', { status: 'active' }, 'status'],
    ['an action without its text', { default: { action: 'message' } }, 'text'],
    ['an unknown action', { default: { action: 'wave' } }, 'default.action'],
    [
      'an empty refusal text',
      {
        default: {
          action: 'message',
          text: 'Closed.',
          refusal_texts: { unlinked: '' },
        },
      },
      'refusal_texts.unlinked',
    ],
  ])('validation refuses %s', async (_name, over, field) => {
    const errors = await validate(line(over));
    expect(errors).toHaveLength(1);
    expect(`${errors[0].path} ${errors[0].message}`).toContain(field);
  });

  test('a template connects a channel to the agent it declares', async () => {
    const res = await project.admin.post('/api/v1/formations').send({
      project_id: project.projectId,
      name: 'fm-channel-agent',
      template: {
        resources: {
          Support: {
            type: 'agent',
            properties: { name: 'Support', ai_provider_id: aiProviderId },
          },
          Line: {
            type: 'channel',
            properties: line({
              default: { action: 'agent', agent_id: { ref: 'Support' } },
            }),
          },
        },
      },
    });
    expect(res.body.error).toBeNull();
    const ids = Object.fromEntries(
      res.body.resources.map(
        (resource: { logical_id: string; physical_resource_id: string }) => {
          return [resource.logical_id, resource.physical_resource_id];
        }
      )
    );
    const read = await project.admin.get(`/api/v1/channels/${ids.Line}`);
    expect(read.body.default.agent_id).toBe(ids.Support);
  });

  describe('a resource another type of that name deployed', () => {
    /** The ledger as a registered `channel` type left it. */
    const adopted = async () => {
      const declared = line();
      const { formationId, channelId } = await deploy(declared);
      const legacy = {
        channel: 'telegram',
        status: 'active',
        application_id: '42',
        default: { action: 'agent', agent_id: agentId },
      };
      await db.FormationResource.update(
        { lastAppliedProperties: legacy },
        { where: { physicalResourceId: channelId } }
      );
      await db.Formation.update(
        { template: templateOf(legacy) },
        { where: { publicId: formationId } }
      );
      return { formationId, channelId, declared };
    };

    test('is read and updated under the native properties', async () => {
      const { formationId, channelId, declared } = await adopted();
      const next = { ...declared, max_context_messages: 9 };

      const planned = await plan(formationId, next);
      expect(planned).toMatchObject({
        action: 'update',
        physical_resource_id: channelId,
        diff: { current: { kind: 'telegram', active: true } },
      });
      expect(Object.keys(planned.diff.desired).sort()).toEqual(
        Object.keys(next).sort()
      );

      const res = await update(formationId, next);
      expect(res.body.error).toBeNull();
      const read = await project.admin.get(`/api/v1/channels/${channelId}`);
      expect(read.body.max_context_messages).toBe(9);
      expect(await plan(formationId, next)).toMatchObject({
        action: 'no_change',
        drifted: false,
      });
    });

    test('is deleted with its formation', async () => {
      const { formationId, channelId } = await adopted();
      const res = await project.admin.delete(
        `/api/v1/formations/${formationId}`
      );
      expect(res.status).toBe(200);
      const gone = await project.admin.get(`/api/v1/channels/${channelId}`);
      expect(gone.status).toBe(404);
    });
  });
});
