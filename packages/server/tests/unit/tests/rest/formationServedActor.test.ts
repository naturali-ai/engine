import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import {
  type FormationResourceTypeRegistration,
  parseFormationResourceTypeConfig,
} from 'src/lib/formationResourceTypeConfig';
import {
  registerFormationResourceTypes,
  unregisterFormationResourceTypes,
} from 'src/lib/formationsRegistry';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { createProjectPolicy } from '../../fixtures/bootstrap';
import {
  type FakeFormationHandler,
  HANDLER_SECRET,
  startFakeFormationHandler,
  TEST_CHANNEL_ACTIONS,
} from '../../fixtures/formationHandler';
import { proposeCalls } from '../../fixtures/scriptedModel';
import {
  authenticatedTestClient,
  clientFor,
  workAuthorityOf,
} from '../../testClient';

type Resources = Record<string, object>;
type Client = ReturnType<typeof clientFor>;

/**
 * A formation applied by a request serving an actor reaches the items that
 * actor's own calls reach (`lib/formationServedActor.ts`).
 */
describe('A formation a request serving an actor applies', () => {
  let turn: AgentToolTurn;
  let handler: FakeFormationHandler;
  let agentId: string;
  let storeId: string;
  let policyId: string;
  let actorA: string;
  let actorB: string;
  let actorToken: string;
  let userId: string;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  /** The calls of a turn that serves actor A. */
  const asActor = () => {
    return clientFor({
      ...workAuthorityOf({ project: turn.projectId, user: userId }),
      actor: actorA,
    });
  };

  const created = async (route: string, body: object) => {
    const res = await turn.api().post(`/api/v1/${route}`).send(body);
    expect(res.status).toBe(201);
    return res.body;
  };

  const createActor = async (): Promise<string> => {
    const { id } = await created('actors', {
      project_id: turn.projectId,
      name: turn.unique('actor'),
    });
    return id;
  };

  const session = (properties: object = {}) => {
    return {
      type: 'session',
      properties: { agent_id: agentId, name: 'planned', ...properties },
    };
  };

  const conversation = (properties: object = {}) => {
    return { type: 'conversation', properties };
  };

  const memory = (content = 'likes tea') => {
    return {
      type: 'memory',
      properties: { memory_store_id: storeId, content },
    };
  };

  const chan = {
    type: 'test_channel',
    properties: { name: 'Support', kind: 'whatsapp' },
  };

  const group = (properties: object = {}) => {
    return { type: 'actor_group', properties: { name: 'team', ...properties } };
  };

  const deploy = (client: Client, resources: Resources, extra: object = {}) => {
    return client.post('/api/v1/formations').send({
      project_id: turn.projectId,
      name: turn.unique('stack'),
      template: { resources, ...extra },
    });
  };

  const deployed = async (client: Client, resources: Resources) => {
    const res = await deploy(client, resources);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
    return res.body as {
      id: string;
      resources: { logical_id: string; physical_resource_id: string }[];
    };
  };

  const update = (client: Client, id: string, resources: Resources) => {
    return client
      .put(`/api/v1/formations/${id}`)
      .send({ template: { resources } });
  };

  const plan = (client: Client, body: object) => {
    return client
      .post('/api/v1/formations/plan')
      .send({ project_id: turn.projectId, ...body });
  };

  /** Every row an apply that is refused leaves as it was. */
  const rows = async () => {
    const [sessions, conversations, memories, groups, formations, ledger] =
      await Promise.all([
        db.Session.count(),
        db.Conversation.count(),
        db.Memory.count(),
        db.ActorGroup.count(),
        db.Formation.count(),
        db.FormationResource.count(),
      ]);
    return { sessions, conversations, memories, groups, formations, ledger };
  };

  type Refusal = {
    status: number;
    body: { error?: { code: string; meta?: object } };
  };

  const mismatch = (res: Refusal, logicalId: string) => {
    expect(res.body.error?.code).toBe('ACTOR_MISMATCH');
    expect(res.status).toBe(400);
    expect(res.body.error?.meta).toMatchObject({
      actor_id: actorA,
      logical_id: logicalId,
    });
  };

  /** `run` is refused for `logicalId`, having written nothing. */
  const refused = async (
    run: () => PromiseLike<Refusal>,
    logicalId: string
  ) => {
    const before = await rows();
    const res = await run();
    expect(await rows()).toEqual(before);
    mismatch(res, logicalId);
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    handler = await startFakeFormationHandler();
    turn = await startAgentToolTurn({ prefix: 'formationserved' });
    agentId = await turn.createAgent({});
    ({ id: storeId } = await created('memory-stores', {
      project_id: turn.projectId,
      name: 'facts',
    }));
    ({ id: userId } = (await turn.api().get('/api/v1/users/me')).body);
    actorA = await createActor();
    actorB = await createActor();
    policyId = await createProjectPolicy({
      adminToken: turn.adminToken,
      projectId: turn.projectId,
      actions: [
        'actor-auth:*',
        'actor-groups:*',
        'actors:*',
        'agents:*',
        'conversations:*',
        'formations:*',
        'memories:*',
        'test-channels:*',
      ],
    });
    const minted = await created('actor-tokens', {
      actor_id: actorA,
      audience: actorTokenAudience(),
      policy_ids: [policyId],
    });
    actorToken = minted.access_token;
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    await handler.close();
    await turn.close();
  });

  describe('POST /api/v1/formations', () => {
    test.each<[string, () => object]>([
      [
        'a session of another actor',
        () => {
          return session({ actor_id: actorB });
        },
      ],
      [
        'a session of an id that names nothing',
        () => {
          return session({ actor_id: 'actor_doesnotexist0' });
        },
      ],
      [
        'a session of no actor',
        () => {
          return session();
        },
      ],
      [
        'a conversation of another actor',
        () => {
          return conversation({ actor_id: actorB });
        },
      ],
      [
        'a conversation of no actor',
        () => {
          return conversation();
        },
      ],
      [
        'a memory, which a template declares of no actor',
        () => {
          return memory();
        },
      ],
    ])('declaring %s applies nothing', async (_label, declared) => {
      await refused(async () => {
        return deploy(asActor(), {
          Mine: conversation({ actor_id: actorA }),
          Other: declared(),
        });
      }, 'Other');
    });

    test('an actor named through a parameter or another resource is held too', async () => {
      await refused(async () => {
        return asActor()
          .post('/api/v1/formations')
          .send({
            project_id: turn.projectId,
            name: turn.unique('stack'),
            parameters: { Who: actorB },
            template: {
              parameters: { Who: { type: 'string' } },
              resources: {
                Other: conversation({ actor_id: { param: 'Who' } }),
              },
            },
          });
      }, 'Other');
      await refused(async () => {
        return deploy(asActor(), {
          Made: { type: 'actor', properties: { name: 'made' } },
          Other: conversation({ actor_id: { ref: 'Made' } }),
        });
      }, 'Other');
    });

    test('its own items are created, by its id or one leading to it', async () => {
      const joined = await createActor();
      const own = await db.Actor.findOne({ where: { publicId: actorA } });
      await db.Actor.update(
        { mergedIntoId: own!.id },
        { where: { publicId: joined } }
      );
      const { resources } = await deployed(asActor(), {
        Session: session({ actor_id: actorA }),
        Conversation: conversation({ actor_id: joined }),
      });
      const [sessionId, conversationId] = ['Session', 'Conversation'].map(
        (logicalId) => {
          return resources.find((resource) => {
            return resource.logical_id === logicalId;
          })!.physical_resource_id;
        }
      );
      const read = await asActor().get(`/api/v1/sessions/${sessionId}`);
      expect(read.body.actor_id).toBe(actorA);
      expect(
        (await asActor().get(`/api/v1/conversations/${conversationId}`)).status
      ).toBe(200);
    });

    test('what belongs to no actor is applied', async () => {
      const { resources } = await deployed(asActor(), {
        Store: { type: 'memory_store', properties: { name: 'shared' } },
      });
      expect(resources).toHaveLength(1);
    });

    test('a project credential declares any actor or none', async () => {
      await deployed(turn.api(), {
        Session: session({ actor_id: actorB }),
        Conversation: conversation(),
        Memory: memory('a project fact'),
      });
    });
  });

  describe('an actor known only once a resource is written', () => {
    beforeEach(() => {
      handler.reset();
      registerFormationResourceTypes({
        registrations: [
          handler.registration({
            capabilities: ['read'],
            servedActor: 'shared',
          }),
        ],
      });
      handler.replies.create = {
        status: 200,
        body: { physical_resource_id: 'chn_1' },
      };
      handler.replies.update = {
        status: 200,
        body: { physical_resource_id: 'chn_2' },
      };
    });

    afterEach(() => {
      unregisterFormationResourceTypes({ names: ['test_channel'] });
    });

    const publishing = (actorId: string) => {
      handler.replies.read = {
        status: 200,
        body: {
          exists: true,
          physical_resource_id: 'chn_1',
          properties: chan.properties,
          outputs: { person: actorId },
        },
      };
    };

    const reading = (name = 'Support') => {
      return {
        Chan: { ...chan, properties: { ...chan.properties, name } },
        Other: conversation({ actor_id: { ref_attr: 'Chan.person' } }),
      };
    };

    test('is refused before that resource is written', async () => {
      publishing(actorB);
      await refused(async () => {
        return deploy(asActor(), reading());
      }, 'Other');
      expect(handler.recorded).toEqual([]);
    });

    test('is refused by the write when it changes during the apply', async () => {
      publishing(actorA);
      const { id } = await deployed(asActor(), { Chan: chan });
      const replies = [actorA, actorB];
      const read = handler.replies.read as { status: number; body: object };
      handler.replies.read = () => {
        return {
          ...read,
          body: {
            ...read.body,
            outputs: {
              person: replies.length > 1 ? replies.shift() : replies[0],
            },
          },
        };
      };
      const before = await rows();
      const res = await update(asActor(), id, reading());
      expect((await rows()).conversations).toBe(before.conversations);
      expect(res.body.status).toBe('failed');
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
    });
  });

  describe('a formation holding what another person owns', () => {
    const DECLARED: [string, () => object, () => object][] = [
      [
        'a session',
        () => {
          return session({ actor_id: actorB });
        },
        () => {
          return session({ actor_id: actorB, name: 'read' });
        },
      ],
      [
        'a conversation of no actor',
        () => {
          return conversation({ name: 'theirs' });
        },
        () => {
          return conversation({ name: 'read' });
        },
      ],
      [
        'a memory',
        () => {
          return memory('takes sugar');
        },
        () => {
          return memory('takes none');
        },
      ],
      [
        'an actor',
        () => {
          return { type: 'actor', properties: { name: 'theirs' } };
        },
        () => {
          return { type: 'actor', properties: { name: 'read' } };
        },
      ],
      [
        'an actor group',
        () => {
          return group();
        },
        () => {
          return group({ name: 'read' });
        },
      ],
    ];

    test.each(DECLARED)(
      '%s is not planned, changed, removed or deleted',
      async (_label, stored, changed) => {
        const { id, resources } = await deployed(turn.api(), {
          Theirs: stored(),
        });
        const edit = { Theirs: changed() };
        await refused(async () => {
          return plan(asActor(), {
            formation_id: id,
            template: { resources: edit },
          });
        }, 'Theirs');
        await refused(async () => {
          return update(asActor(), id, edit);
        }, 'Theirs');
        const empty = {
          Store: { type: 'memory_store', properties: { name: 'kept' } },
        };
        await refused(async () => {
          return plan(asActor(), {
            formation_id: id,
            template: { resources: empty },
          });
        }, 'Theirs');
        await refused(async () => {
          return update(asActor(), id, empty);
        }, 'Theirs');
        await refused(async () => {
          return asActor().delete(`/api/v1/formations/${id}`);
        }, 'Theirs');
        const after = await turn.api().get(`/api/v1/formations/${id}`);
        expect(after.body.status).toBe('active');
        expect(after.body.resources).toEqual(resources);
        const removed = await turn.api().delete(`/api/v1/formations/${id}`);
        expect(removed.status).toBe(200);
      }
    );

    test("an actor access token's plan is refused alike", async () => {
      const { id } = await deployed(turn.api(), {
        Theirs: conversation({ actor_id: actorB }),
      });
      await refused(async () => {
        return plan(authenticatedTestClient(actorToken), {
          formation_id: id,
          template: { resources: { Theirs: conversation({ name: 'read' }) } },
        });
      }, 'Theirs');
    });

    test('is updated around it, and a plan reads none of it', async () => {
      const theirs = session({ actor_id: actorB, name: 'private' });
      const { id, resources } = await deployed(turn.api(), { Theirs: theirs });
      await db.Session.update(
        { name: 'renamed since' },
        { where: { publicId: resources[0].physical_resource_id } }
      );
      const template = {
        resources: {
          Theirs: theirs,
          Mine: conversation({ actor_id: actorA }),
        },
      };
      const planned = await plan(asActor(), { formation_id: id, template });
      expect(planned.status).toBe(200);
      expect(JSON.stringify(planned.body)).not.toContain('renamed since');
      const res = await update(asActor(), id, template.resources);
      expect(res.body.status).toBe('active');
    });
  });

  describe('its own formation', () => {
    test('is planned, updated and deleted', async () => {
      const { id } = await deployed(asActor(), {
        Mine: conversation({ actor_id: actorA }),
      });
      const edit = { Mine: conversation({ actor_id: actorA, name: 'new' }) };
      const planned = await plan(asActor(), {
        formation_id: id,
        template: { resources: edit },
      });
      expect(planned.status).toBe(200);
      const updated = await update(asActor(), id, edit);
      expect(updated.body.status).toBe('active');
      const deleted = await asActor().delete(`/api/v1/formations/${id}`);
      expect(deleted.status).toBe(200);
    });

    test('gives none of its items to another actor', async () => {
      const { id } = await deployed(asActor(), {
        Mine: conversation({ actor_id: actorA }),
      });
      await refused(async () => {
        return update(asActor(), id, {
          Mine: conversation({ actor_id: actorB }),
        });
      }, 'Mine');
    });

    test('is deleted once its items are gone', async () => {
      const { id } = await deployed(asActor(), {
        Mine: conversation({ actor_id: actorA }),
        Made: { type: 'actor', properties: { name: 'made' } },
        Team: group(),
      });
      // The made actor is not the one served, so only the project reads its id.
      const { resources } = (await turn.api().get(`/api/v1/formations/${id}`))
        .body;
      const routes: Record<string, string> = {
        Mine: 'conversations',
        Made: 'actors',
        Team: 'actor-groups',
      };
      for (const resource of resources) {
        const gone = await turn
          .api()
          .delete(
            `/api/v1/${routes[resource.logical_id]}/${resource.physical_resource_id}`
          );
        expect(gone.status).toBeLessThan(300);
      }
      const deleted = await asActor().delete(`/api/v1/formations/${id}`);
      expect(deleted.status).toBe(200);
    });

    test('that fails removes what it created', async () => {
      const before = await rows();
      const res = await deploy(asActor(), {
        Made: { type: 'actor', properties: { name: 'made' } },
        Mine: conversation({ actor_id: actorA }),
        Broken: {
          type: 'session',
          properties: {
            agent_id: 'agent_doesnotexist0',
            actor_id: actorA,
          },
          depends_on: ['Made', 'Mine'],
        },
      });
      expect(res.body.status).toBe('failed');
      const after = await rows();
      expect(after.conversations).toBe(before.conversations);
      const events = await turn
        .api()
        .get(`/api/v1/formations/${res.body.id}/events`);
      const rollbacks = events.body.data[0].events.filter(
        (event: { action: string }) => {
          return event.action === 'rollback';
        }
      );
      expect(
        rollbacks.map((event: { status: string }) => {
          return event.status;
        })
      ).toEqual(['completed', 'completed']);
    });
  });

  describe('an actor group', () => {
    const forbidden = (res: {
      status: number;
      body: { error?: { code: string } };
    }) => {
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe('ACTOR_GROUP_POLICIES_FORBIDDEN');
    };

    test('starts with the served actor as its admin, who changes and deletes it', async () => {
      const { id, resources } = await deployed(asActor(), { Team: group() });
      const groupId = resources[0].physical_resource_id;
      const members = await turn
        .api()
        .get(`/api/v1/actor-groups/${groupId}/members`);
      expect(members.body.data).toMatchObject([
        { actor_id: actorA, role: 'admin' },
      ]);
      const policies = await turn
        .api()
        .patch(`/api/v1/actor-groups/${groupId}`)
        .send({ policy_ids: [policyId] });
      expect(policies.status).toBe(200);
      const renamed = await update(asActor(), id, {
        Team: group({ name: 'renamed' }),
      });
      expect(renamed.body.status).toBe('active');
      const read = await turn.api().get(`/api/v1/actor-groups/${groupId}`);
      expect(read.body).toMatchObject({
        name: 'renamed',
        policy_ids: [policyId],
      });
      const deleted = await asActor().delete(`/api/v1/formations/${id}`);
      expect(deleted.status).toBe(200);
    });

    test('takes no policies from it', async () => {
      const before = await rows();
      const policies = { member_policy_ids: [policyId] };
      forbidden(await deploy(asActor(), { Team: group(policies) }));
      expect(await rows()).toEqual(before);
      const { id } = await deployed(asActor(), { Team: group() });
      forbidden(await update(asActor(), id, { Team: group(policies) }));
    });
  });

  describe('a type whose own routes refuse a request serving an actor', () => {
    const staticCode = (email: string, code = '123456') => {
      return { type: 'actor_auth_static_code', properties: { email, code } };
    };

    const closed = async (run: () => PromiseLike<Refusal>) => {
      const before = await rows();
      const codes = await db.ActorAuthStaticCode.count();
      const res = await run();
      expect(res.body.error?.code).toBe('SERVED_ACTOR_REFUSED');
      expect(res.status).toBe(403);
      expect(res.body.error?.meta).toMatchObject({
        actor_id: actorA,
        logical_id: 'Code',
        resource_type: 'actor_auth_static_code',
      });
      expect(await rows()).toEqual(before);
      expect(await db.ActorAuthStaticCode.count()).toBe(codes);
    };

    test('is not declared', async () => {
      await closed(async () => {
        return deploy(asActor(), {
          Mine: conversation({ actor_id: actorA }),
          Code: staticCode('new@example.com'),
        });
      });
      await closed(async () => {
        return plan(asActor(), {
          template: { resources: { Code: staticCode('new@example.com') } },
        });
      });
    });

    test('is not planned, changed, removed or deleted', async () => {
      const { id } = await deployed(turn.api(), {
        Code: staticCode('held@example.com'),
      });
      const edits: Resources[] = [
        { Code: staticCode('held@example.com', '654321') },
        { Store: { type: 'memory_store', properties: { name: 'kept' } } },
      ];
      for (const resources of edits) {
        await closed(async () => {
          return plan(asActor(), {
            formation_id: id,
            template: { resources },
          });
        });
        await closed(async () => {
          return update(asActor(), id, resources);
        });
      }
      await closed(async () => {
        return asActor().delete(`/api/v1/formations/${id}`);
      });
      const removed = await turn.api().delete(`/api/v1/formations/${id}`);
      expect(removed.status).toBe(200);
    });
  });

  describe('an operator-registered type its registration does not open', () => {
    /** As a registration file declares it, stating no `served_actor`. */
    const unstated = (): FormationResourceTypeRegistration => {
      const [create, update, remove] = TEST_CHANNEL_ACTIONS;
      const [registration] = parseFormationResourceTypeConfig({
        config: {
          resource_types: [
            {
              name: 'test_channel',
              handler: {
                url: `${handler.baseUrl}/formation-resources`,
                secret_env: 'TEST_CHANNEL_SECRET',
              },
              writer: {
                resource_type: 'test_channel',
                create,
                update,
                delete: remove,
              },
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  kind: { type: 'string' },
                },
                required: ['name', 'kind'],
              },
            },
          ],
        },
        builtInTypes: new Set(),
        env: { TEST_CHANNEL_SECRET: HANDLER_SECRET },
        source: 'formationServedActor.test.ts',
      });
      return registration;
    };

    const writes = () => {
      return handler.recorded.filter(({ body }) => {
        return ['create', 'update', 'delete'].includes(
          String(body.request_type)
        );
      });
    };

    const closed = async (run: () => PromiseLike<Refusal>) => {
      const before = await rows();
      const written = writes().length;
      const res = await run();
      expect(res.body.error?.code).toBe('SERVED_ACTOR_REFUSED');
      expect(res.status).toBe(403);
      expect(res.body.error?.meta).toMatchObject({
        actor_id: actorA,
        logical_id: 'Chan',
        resource_type: 'test_channel',
      });
      expect(await rows()).toEqual(before);
      expect(writes()).toHaveLength(written);
    };

    describe.each<[string, () => FormationResourceTypeRegistration]>([
      ['stating no served_actor', unstated],
      [
        'refused',
        () => {
          return handler.registration({ servedActor: 'refused' });
        },
      ],
    ])('%s', (_label, registration) => {
      beforeEach(() => {
        handler.reset();
        registerFormationResourceTypes({ registrations: [registration()] });
        handler.replies.create = {
          status: 200,
          body: { physical_resource_id: 'chn_1' },
        };
      });

      afterEach(() => {
        unregisterFormationResourceTypes({ names: ['test_channel'] });
      });

      test('is not declared or planned', async () => {
        await closed(async () => {
          return deploy(asActor(), {
            Mine: conversation({ actor_id: actorA }),
            Chan: chan,
          });
        });
        await closed(async () => {
          return plan(asActor(), { template: { resources: { Chan: chan } } });
        });
      });

      test('is deployed by a project credential, and not changed or deleted for the actor', async () => {
        const { id } = await deployed(turn.api(), { Chan: chan });
        expect(writes()).toHaveLength(1);
        const renamed = {
          Chan: {
            ...chan,
            properties: { ...chan.properties, name: 'Renamed' },
          },
        };
        await closed(async () => {
          return update(asActor(), id, renamed);
        });
        await closed(async () => {
          return asActor().delete(`/api/v1/formations/${id}`);
        });
        const removed = await turn.api().delete(`/api/v1/formations/${id}`);
        expect(removed.status).toBe(200);
      });
    });
  });

  describe("a session turn's apply", () => {
    let builtinAgent: string;
    let builtinName: string;

    beforeAll(async () => {
      const tool = await turn.createTool({
        type: 'builtin',
        execute: undefined,
        parameters: undefined,
        actions: ['apply-formation'],
      });
      builtinName = tool.name;
      builtinAgent = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
      });
    });

    /** What a turn of actor A applying `resources` answers. */
    const applyInTurn = async (
      name: string,
      resources: Resources,
      group?: string
    ) => {
      const { id } = await created('sessions', {
        agent_id: builtinAgent,
        actor_id: actorA,
        ...(group ? { actor_group_id: group } : {}),
      });
      await created(`sessions/${id}/messages`, {
        message: proposeCalls([
          {
            name: `${builtinName}_apply-formation`,
            args: { name, template: { resources } },
          },
        ]).content,
      });
      const res = await turn
        .api()
        .post(`/api/v1/sessions/${id}/generate?wait=true`);
      expect(res.status).toBe(200);
      return JSON.stringify(res.body.content);
    };

    test("applies its own actor's items and no other's", async () => {
      const stack = turn.unique('turn');
      const own = await applyInTurn(stack, {
        Mine: conversation({ actor_id: actorA }),
      });
      expect(own).toContain('active');
      const before = await rows();
      const other = await applyInTurn(turn.unique('turn'), {
        Theirs: conversation({ actor_id: actorB }),
      });
      expect(other).toContain('ACTOR_MISMATCH');
      expect((await rows()).formations).toBe(before.formations);
    });

    test('deploys no operator-registered type its registration does not open', async () => {
      handler.reset();
      registerFormationResourceTypes({
        registrations: [handler.registration({})],
      });
      try {
        const before = await rows();
        const answer = await applyInTurn(turn.unique('turn'), { Chan: chan });
        expect(answer).toContain('SERVED_ACTOR_REFUSED');
        const after = await rows();
        expect([after.formations, after.ledger]).toEqual([
          before.formations,
          before.ledger,
        ]);
        expect(handler.recorded).toEqual([]);
      } finally {
        unregisterFormationResourceTypes({ names: ['test_channel'] });
      }
    });

    describe('in an actor group', () => {
      let groupId: string;
      let otherGroupId: string;

      const groupOfA = async () => {
        const { id } = await created('actor-groups', {
          project_id: turn.projectId,
          name: turn.unique('group'),
        });
        const member = await turn
          .api()
          .put(`/api/v1/actor-groups/${id}/members/${actorA}`)
          .send({ role: 'member' });
        expect(member.status).toBe(200);
        return id;
      };

      /** The deployed formation `name`, and the group its session acts in. */
      const sessionOf = async (name: string) => {
        const stored = await db.Formation.findOne({ where: { name } });
        const formation = await turn
          .api()
          .get(`/api/v1/formations/${stored!.publicId}`);
        const [resource] = formation.body.resources;
        const read = await turn
          .api()
          .get(`/api/v1/sessions/${resource.physical_resource_id}`);
        return { id: stored!.publicId, group: read.body.actor_group_id };
      };

      beforeAll(async () => {
        groupId = await groupOfA();
        otherGroupId = await groupOfA();
      });

      test('opens a session in that group, which an update keeps', async () => {
        const name = turn.unique('turn');
        await applyInTurn(
          name,
          { Mine: session({ actor_id: actorA }) },
          groupId
        );
        const { id, group: opened } = await sessionOf(name);
        expect(opened).toBe(groupId);
        const updated = await update(turn.api(), id, {
          Mine: session({ actor_id: actorA, name: 'renamed' }),
        });
        expect(updated.body.status).toBe('active');
        expect((await sessionOf(name)).group).toBe(groupId);
      });

      test('opens none in another group', async () => {
        const before = await rows();
        const answer = await applyInTurn(
          turn.unique('turn'),
          {
            Mine: session({ actor_id: actorA, actor_group_id: otherGroupId }),
          },
          groupId
        );
        expect(answer).toContain('ACTOR_GROUP_MISMATCH');
        // The turn's own session, and none of the deploy's.
        expect((await rows()).sessions).toBe(before.sessions + 1);
      });
    });
  });
});
