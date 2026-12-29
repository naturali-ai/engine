import { db } from 'src/db';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { clientFor, workAuthorityOf } from '../../testClient';

const MASK = { no_echo: true };
/** What every value of another person's holds, so one check finds any of it. */
const THEIRS = secretSentinel({ label: 'theirs' });
const PHONE = `+5511 ${THEIRS}`;

/**
 * What a formation answers a request serving an actor of items that are not
 * that actor's (`lib/formationServedView.ts`).
 */
describe('A formation a request serving an actor reads', () => {
  let turn: AgentToolTurn;
  let agentId: string;
  let storeId: string;
  let userId: string;
  let actorA: string;
  let actorB: string;

  const asActor = () => {
    return clientFor({
      ...workAuthorityOf({ project: turn.projectId, user: userId }),
      actor: actorA,
    });
  };

  const created = async (route: string, body: object) => {
    const res = await turn
      .api()
      .post(`/api/v1/${route}`)
      .send({ project_id: turn.projectId, ...body });
    expect(res.status).toBe(201);
    return res.body;
  };

  const session = (properties: object) => {
    return {
      type: 'session',
      properties: { agent_id: agentId, ...properties },
    };
  };

  const theirTemplate = () => {
    return {
      parameters: {
        Phone: { type: 'string', default: `default ${THEIRS}` },
        Tone: { type: 'string', default: 'kind' },
      },
      resources: {
        Theirs: session({
          actor_id: actorB,
          name: { sub: `${THEIRS} \${Phone}` },
        }),
        Mine: session({ actor_id: actorA, name: 'mine' }),
        Note: {
          type: 'memory',
          properties: { memory_store_id: storeId, content: THEIRS },
        },
        Store: {
          type: 'memory_store',
          properties: { name: { param: 'Tone' } },
        },
      },
      outputs: {
        TheirSession: { ref: 'Theirs' },
        TheirText: { sub: 'x ${Theirs}' },
        TheirPhone: { param: 'Phone' },
        MySession: { ref: 'Mine' },
      },
      metadata: { theirs: { ref: 'Theirs' }, tone: { param: 'Tone' } },
    };
  };

  const deployed = async (template: object = theirTemplate()) => {
    const body = await created('formations', {
      name: turn.unique('stack'),
      template,
      parameters: { Phone: PHONE },
    });
    expect(body.status).toBe('active');
    return body;
  };

  const physicalId = (
    formation: {
      resources: { logical_id: string; physical_resource_id: string | null }[];
    },
    logicalId: string
  ) => {
    return formation.resources.find((resource) => {
      return resource.logical_id === logicalId;
    })?.physical_resource_id;
  };

  /** Nothing of what is not actor A's, wherever it stands in the answer. */
  const holdsNothingOfOthers = (
    body: unknown,
    formation: Parameters<typeof physicalId>[0]
  ) => {
    const text = JSON.stringify(body);
    expect(text).not.toContain(THEIRS);
    expect(text).not.toContain(actorB);
    expect(text).not.toContain(physicalId(formation, 'Theirs'));
    expect(text).not.toContain(physicalId(formation, 'Note'));
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'formationread' });
    agentId = await turn.createAgent({});
    ({ id: storeId } = await created('memory-stores', { name: 'facts' }));
    ({ id: userId } = (await turn.api().get('/api/v1/users/me')).body);
    ({ id: actorA } = await created('actors', { name: 'A' }));
    ({ id: actorB } = await created('actors', { name: 'B' }));
  });

  afterAll(async () => {
    await turn.close();
  });

  test('holds the declaration, the id and the values of its own items only', async () => {
    const formation = await deployed();
    const res = await asActor().get(`/api/v1/formations/${formation.id}`);
    expect(res.status).toBe(200);
    holdsNothingOfOthers(res.body, formation);
    const { template, resources } = res.body;
    expect(template.resources.Theirs).toEqual({
      type: 'session',
      properties: { agent_id: MASK, actor_id: MASK, name: MASK },
    });
    expect(template.resources.Note.properties).toEqual({
      memory_store_id: MASK,
      content: MASK,
    });
    expect(template.parameters.Phone).toEqual({
      type: 'string',
      default: MASK,
    });
    expect(res.body.resolved_parameters).toEqual({
      Phone: '***',
      Tone: 'kind',
    });
    expect(template.resources.Mine).toEqual(formation.template.resources.Mine);
    expect(template.resources.Store).toEqual(
      formation.template.resources.Store
    );
    expect(res.body.outputs).toEqual({
      MySession: physicalId(formation, 'Mine'),
    });
    expect(res.body.resolved_metadata).toEqual({ tone: 'kind' });
    expect(
      resources.map((resource: { physical_resource_id: string | null }) => {
        return resource.physical_resource_id === null;
      })
    ).toEqual(
      resources.map((resource: { logical_id: string }) => {
        return ['Theirs', 'Note'].includes(resource.logical_id);
      })
    );
  });

  test('is listed the same way', async () => {
    const formation = await deployed();
    const res = await asActor().get(
      `/api/v1/formations?project_id=${turn.projectId}&limit=100`
    );
    expect(res.status).toBe(200);
    const listed = res.body.data.find((item: { id: string }) => {
      return item.id === formation.id;
    });
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty('resources');
    holdsNothingOfOthers(listed, formation);
  });

  test('lists its events without the ids of others', async () => {
    const formation = await deployed();
    const res = await asActor().get(
      `/api/v1/formations/${formation.id}/events`
    );
    expect(res.status).toBe(200);
    holdsNothingOfOthers(res.body, formation);
    const events = res.body.data[0].events;
    expect(events).toHaveLength(4);
    expect(JSON.stringify(events)).toContain(physicalId(formation, 'Mine'));
  });

  test("keeps an item's declaration hidden once the item is gone", async () => {
    const formation = await deployed();
    await db.Session.destroy({
      where: { publicId: physicalId(formation, 'Theirs') },
    });
    const res = await asActor().get(`/api/v1/formations/${formation.id}`);
    holdsNothingOfOthers(res.body, formation);
  });

  test("says why another person's item failed by its code alone", async () => {
    const formation = await deployed();
    const failure = (logicalId: string, resourceType: string) => {
      return {
        code: 'VALIDATION_FAILED',
        message: THEIRS,
        meta: {
          logical_id: logicalId,
          resource_type: resourceType,
          detail: THEIRS,
        },
      };
    };
    const fail = async (logicalId: string, resourceType: string) => {
      const error = failure(logicalId, resourceType);
      await db.Formation.update(
        { status: 'failed', error },
        { where: { publicId: formation.id } }
      );
      const row = await db.Formation.findOne({
        where: { publicId: formation.id },
      });
      await db.FormationOperation.update(
        {
          status: 'failed',
          error,
          events: [
            {
              timestamp: '2026-01-01T00:00:00.000Z',
              logicalId,
              resourceType,
              action: 'create',
              status: 'failed',
              error,
            },
          ],
        },
        { where: { formationId: row!.id } }
      );
    };

    await fail('Theirs', 'session');
    const read = await asActor().get(`/api/v1/formations/${formation.id}`);
    expect(read.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      meta: { logical_id: 'Theirs', resource_type: 'session' },
    });
    holdsNothingOfOthers(read.body, formation);
    const events = await asActor().get(
      `/api/v1/formations/${formation.id}/events`
    );
    expect(events.body.data[0].events[0].error.code).toBe('VALIDATION_FAILED');
    holdsNothingOfOthers(events.body, formation);

    await fail('Store', 'memory_store');
    const own = await asActor().get(`/api/v1/formations/${formation.id}`);
    expect(own.body.error).toEqual(failure('Store', 'memory_store'));
  });

  test('hides a failure list naming the item of another person', async () => {
    const formation = await deployed();
    await db.Formation.update(
      {
        error: {
          code: 'FORMATION_REPLACE_CLEANUP_FAILED',
          message: `${THEIRS} ${actorB}`,
          meta: {
            failures: [
              {
                logical_id: 'Mine',
                resource_type: 'session',
                physical_resource_id: physicalId(formation, 'Theirs'),
              },
            ],
          },
        },
      },
      { where: { publicId: formation.id } }
    );
    const res = await asActor().get(`/api/v1/formations/${formation.id}`);
    expect(res.body.error.code).toBe('FORMATION_REPLACE_CLEANUP_FAILED');
    holdsNothingOfOthers(res.body, formation);
  });

  test('leaves out what a stored template says or reads of them', async () => {
    const formation = await deployed();
    const template = theirTemplate();
    const row = await db.Formation.findOne({
      where: { publicId: formation.id },
    });
    await row!.update({
      template: {
        ...template,
        resources: {
          ...template.resources,
          Theirs: session({ actor_id: actorB, [`${THEIRS}_1`]: 'x' }),
          Mine: session({ actor_id: actorA, unknown_of_mine: 'x' }),
        },
        outputs: { Attr: { ref_attr: 'Theirs.name' }, Mine: { ref: 'Mine' } },
      },
      outputs: { Attr: THEIRS, Mine: 'kept' },
    });
    const errorsOf = async (client: ReturnType<typeof asActor>) => {
      const res = await client.get(`/api/v1/formations/${formation.id}`);
      return {
        outputs: res.body.outputs,
        paths: JSON.stringify(res.body.template_errors),
      };
    };
    const whole = await errorsOf(turn.api());
    expect(whole.paths).toContain('resources.Theirs');
    const read = await errorsOf(asActor());
    expect(read.paths).not.toContain('resources.Theirs');
    expect(read.paths).toContain('resources.Mine');
    expect(read.outputs).toEqual({ Mine: 'kept' });
  });

  test('is sent back as read, changing its own item only', async () => {
    const formation = await deployed();
    const read = await asActor().get(`/api/v1/formations/${formation.id}`);
    const { template } = read.body;
    template.resources.Mine.properties.name = 'renamed';
    const parameters = { Phone: PHONE };

    const planned = await asActor().post('/api/v1/formations/plan').send({
      project_id: turn.projectId,
      formation_id: formation.id,
      template,
      parameters,
    });
    expect(planned.status).toBe(200);
    holdsNothingOfOthers(planned.body, formation);
    const changes = Object.fromEntries(
      planned.body.changes.map((change: { logical_id: string }) => {
        return [change.logical_id, change];
      })
    );
    expect(changes.Theirs).toEqual({
      logical_id: 'Theirs',
      resource_type: 'session',
      action: 'no_change',
      drifted: null,
    });
    expect(changes.Mine.action).toBe('update');
    expect(changes.Store.diff.desired).toEqual({ name: 'kind' });

    const updated = await asActor()
      .put(`/api/v1/formations/${formation.id}`)
      .send({ template, parameters });
    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('active');
    holdsNothingOfOthers(updated.body, formation);

    const after = await turn.api().get(`/api/v1/formations/${formation.id}`);
    expect(after.body.template.parameters).toEqual(
      formation.template.parameters
    );
    expect(after.body.template.resources.Theirs).toEqual(
      formation.template.resources.Theirs
    );
  });

  test('gives no masked default to anything that did not read it', async () => {
    const formation = await deployed();
    const read = await asActor().get(`/api/v1/formations/${formation.id}`);
    for (const [part, name, value] of [
      [
        'resources',
        'Mine',
        session({ actor_id: actorA, name: { param: 'Phone' } }),
      ],
      ['outputs', 'Leak', { param: 'Phone' }],
      ['metadata', 'leak', { param: 'Phone' }],
      ['conditions', 'Leak', { equals: [{ param: 'Phone' }, 'guess'] }],
    ] as const) {
      const { template } = read.body;
      const res = await asActor()
        .put(`/api/v1/formations/${formation.id}`)
        .send({
          template: {
            ...template,
            [part]: { ...template[part], [name]: value },
          },
        });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(res.body)).toContain('parameters.Phone');
      expect(JSON.stringify(res.body)).not.toContain(THEIRS);
    }
  });

  test('is whole for a project credential', async () => {
    const formation = await deployed();
    const res = await turn.api().get(`/api/v1/formations/${formation.id}`);
    expect(res.body.template).toEqual(theirTemplate());
    expect(res.body.resolved_parameters.Phone).toBe(PHONE);
    expect(res.body.outputs.TheirSession).toBe(physicalId(formation, 'Theirs'));
    expect(physicalId(res.body, 'Theirs')).toMatch(/^sess_/);
    const events = await turn
      .api()
      .get(`/api/v1/formations/${formation.id}/events`);
    expect(JSON.stringify(events.body)).toContain(
      physicalId(formation, 'Theirs')
    );
  });

  test("why its own item's deploy failed is told whole", async () => {
    const res = await asActor()
      .post('/api/v1/formations')
      .send({
        project_id: turn.projectId,
        name: turn.unique('stack'),
        template: {
          resources: {
            Mine: {
              type: 'session',
              properties: { agent_id: 'agent_missing', actor_id: actorA },
            },
          },
        },
      });
    expect(res.body.status).toBe('failed');
    const direct = await turn.api().get(`/api/v1/formations/${res.body.id}`);
    expect(res.body.error).toEqual(direct.body.error);
  });
});
