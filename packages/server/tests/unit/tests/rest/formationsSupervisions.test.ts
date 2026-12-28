import type { JsonObject } from '@naturali/control';
import { db } from 'src/db';
import { closeSupervision } from 'src/lib/supervisionDeploy';

import { createScopedPrincipal } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import {
  setupSupervisedProject,
  tablesWith,
} from '../../fixtures/supervisionContent';
import {
  conformanceKind,
  restockConfig,
  sendAsHost,
} from '../../fixtures/supervisions';

/** A kind and a supervision as a formation declares, keeps and removes them. */

type World = Awaited<ReturnType<typeof setupSupervisedProject>>;
type Resources = Record<string, object>;
type Parameters = Record<string, string>;
type Failure = { logical_id: string; error: { code: string } };

let world: World;
let projectId: string;
let person: { type: string; id: string };
let seq = 0;

/** `config` with a `no_echo` parameter for each value, and the values. */
const throughParameters = (config: JsonObject) => {
  const parameters: Record<string, object> = {};
  const values: Parameters = {};
  const declare = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(declare);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          return [key, declare(item)];
        })
      );
    }
    const name = `P${Object.keys(values).length}`;
    parameters[name] = { type: typeof value, no_echo: true };
    values[name] = String(value);
    return { param: name };
  };
  return { config: declare(config), parameters, values };
};

const kindResource = (content: object = conformanceKind('restock')) => {
  return { type: 'supervision_kind', properties: { content } };
};

const supervisionResource = (config: unknown) => {
  return {
    type: 'supervision',
    properties: { kind: { key: 'restock', version: 1 }, config },
    depends_on: ['Kind'],
  };
};

const configOf = (subject: string, more: JsonObject = {}) => {
  return { ...restockConfig({ subject, person }), ...more };
};

/** The kind, and a supervision of `subject` by it. */
const stackOf = (subject: string, more?: JsonObject) => {
  const said = throughParameters(configOf(subject, more));
  return {
    template: {
      parameters: said.parameters,
      resources: {
        Kind: kindResource(),
        Shelf: supervisionResource(said.config),
      },
    },
    parameters: said.values,
  };
};

/** A formation has an `error` of its own, so `done` does not read it. */
const formationOf = async (answer: ReturnType<World['call']>) => {
  const { status, body } = await answer;
  expect({ ok: status < 300, code: body.error?.code }).toMatchObject({
    ok: true,
  });
  return body;
};

const create = async (body: object) => {
  seq += 1;
  const named = { project_id: projectId, name: `stack-${seq}` };
  const route = '/formations';
  return formationOf(world.call('post', route, { ...named, ...body }));
};

const update = async (id: string, body: object) => {
  const { name } = await formationOf(world.call('get', `/formations/${id}`));
  const named = { project_id: projectId, name };
  return formationOf(
    world.call('post', '/formations/apply', { ...named, ...body })
  );
};

const idOf = (
  { resources }: { resources: Record<string, string>[] },
  logicalId: string
) => {
  return resources.find(({ logical_id }) => {
    return logical_id === logicalId;
  })?.physical_resource_id as string;
};

const deployed = async (subject: string) => {
  const formation = await create(stackOf(subject));
  expect(formation).toMatchObject({ status: 'active', error: null });
  return {
    formation: formation.id as string,
    supervision: idOf(formation, 'Shelf'),
    kind: idOf(formation, 'Kind'),
  };
};

const read = (id: string) => {
  return world.done(world.call('get', `/supervisions/${id}`));
};

const errorsOf = async (template: object) => {
  const { errors } = await world.done(
    world.call('post', '/formations/validate', { template })
  );
  return errors as { path: string; message: string }[];
};

/** An action that waits for somebody. */
const openAction = async (id: string, subject: string) => {
  await world.observe(subject, { name: 'stock.level', value: { qty: 1 } });
  await sendAsHost({ id });
  expect((await read(id)).open_action).not.toBeNull();
};

const teardown = async (formation: string, token?: string) => {
  const route = `/formations/${formation}`;
  const { status, body } = await world.call('delete', route, {}, token);
  const failures: Failure[] = body.error?.meta?.failures ?? [];
  return {
    status,
    refused: failures.map(({ logical_id, error }) => {
      return [logical_id, error.code];
    }),
  };
};

beforeAll(async () => {
  world = await setupSupervisedProject('formationsupervisions');
  ({ projectId } = world);
  const { publicId } = decodeJwtClaims(world.adminToken);
  person = { type: 'user', id: String(publicId) };
}, 60_000);

describe('a formation that declares a kind and a supervision', () => {
  test('publishes, opens, and on teardown closes and keeps both', async () => {
    const { formation, supervision, kind } = await deployed('shelf:whole');
    expect(await read(supervision)).toMatchObject({
      config: configOf('shelf:whole'),
      kind: { id: kind },
      closed_at: null,
    });

    expect(await teardown(formation)).toEqual({ status: 200, refused: [] });

    expect((await read(supervision)).closed_at).not.toBeNull();
    const { data } = await world.done(
      world.call('get', `/supervisions/${supervision}/records`)
    );
    expect(data).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({
          principal: expect.objectContaining(person),
        }),
        record: expect.objectContaining({
          event: expect.objectContaining({ type: 'close' }),
        }),
      }),
    ]);
    await world.done(world.call('get', `/supervision-kinds/${kind}`));
  });

  test('a supervision the template drops is closed', async () => {
    const { formation, supervision } = await deployed('shelf:dropped');
    const after = await update(formation, {
      template: { resources: { Kind: kindResource() } },
    });
    expect(after).toMatchObject({ status: 'active', error: null });
    expect((await read(supervision)).closed_at).not.toBeNull();
  });

  test('one that is closed already is gone', async () => {
    const { formation, supervision } = await deployed('shelf:closed');
    await world.done(world.send(supervision, { type: 'close' }));
    expect(await teardown(formation)).toEqual({ status: 200, refused: [] });
    expect((await read(supervision)).generation).toBe(1);
  });

  test('a teardown waits for who decides the supervision', async () => {
    const { formation, supervision } = await deployed('shelf:busy');
    const holding = await db.sequelize.transaction();
    await db.Supervision.findOne({
      where: { publicId: supervision },
      lock: true,
      transaction: holding,
    });
    const answer = teardown(formation);
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    await holding.commit();
    expect(await answer).toEqual({ status: 200, refused: [] });
    expect((await read(supervision)).closed_at).not.toBeNull();
  });
});

test('a close that another event overtakes is sent again', async () => {
  const { supervision } = await deployed('shelf:overtaken');
  // Between the first read and the event it leads to, another one decides.
  let overtaken = false;
  db.Supervision.addHook('afterFind', 'overtake', async () => {
    db.Supervision.removeHook('afterFind', 'overtake');
    await sendAsHost({ id: supervision });
    overtaken = true;
  });
  await closeSupervision({
    id: supervision,
    sender: { ...person, kind: 'human', identity: person.id, acts_for: null },
  });
  expect(overtaken).toBe(true);
  const closed = await read(supervision);
  expect(closed.closed_at).not.toBeNull();
  expect(closed.generation).toBe(2);
});

describe('a deploy that fails after it opened a supervision', () => {
  test('closes it as the deployer, and the corrected one opens another', async () => {
    const secret = 'sentinel-91be04';
    const stack = stackOf(secret);
    const { Kind, Shelf } = stack.template.resources;
    const Taken = { ...Shelf, depends_on: ['Shelf'] };
    const template = { ...stack.template, resources: { Kind, Shelf, Taken } };
    const failed = await create({ ...stack, template });
    expect(failed).toMatchObject({
      status: 'failed',
      error: {
        code: 'SUPERVISION_SUBJECT_TAKEN',
        meta: { logical_id: 'Taken' },
      },
    });

    const { data } = await world.done(
      world.call(
        'get',
        `/supervisions?project_id=${projectId}&subject=${secret}`
      )
    );
    expect(data).toEqual([
      expect.objectContaining({ closed_at: expect.any(String) }),
    ]);
    const [{ id: first }] = data;
    const records = await world.done(
      world.call('get', `/supervisions/${first}/records`)
    );
    expect(records.data).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({
          principal: expect.objectContaining(person),
        }),
        record: expect.objectContaining({
          event: expect.objectContaining({ type: 'close' }),
        }),
      }),
    ]);

    const corrected = await update(failed.id, stack);
    expect(corrected).toMatchObject({ status: 'active', error: null });
    const second = idOf(corrected, 'Shelf');
    expect(second).not.toBe(first);
    expect((await read(second)).closed_at).toBeNull();

    const kept = await tablesWith(secret);
    expect(
      kept.filter((table) => {
        return table.startsWith('formation');
      })
    ).toEqual([]);
    const row = await db.Formation.findOne({ where: { publicId: failed.id } });
    expect(row!.template).toEqual(stack.template);
    const resources = await db.FormationResource.findAll({
      where: { formationId: row!.id, resourceType: 'supervision' },
    });
    expect(resources.length).toBeGreaterThan(0);
    for (const { lastAppliedProperties } of resources) {
      expect(Object.keys(lastAppliedProperties ?? {})).not.toContain('config');
    }
  });
});

test('a kind that is not one is refused before the deploy', async () => {
  const content = { ...conformanceKind('restock'), states: {} };
  const errors = await errorsOf({
    resources: { Kind: kindResource(content) },
  });
  expect(errors).toEqual([
    {
      path: 'resources.Kind.properties.content',
      message: expect.stringMatching(/^Kind validation failed: /),
    },
  ]);
});

describe('what it declares again', () => {
  test('the same changes nothing', async () => {
    const { formation, supervision } = await deployed('shelf:same');
    const after = await update(formation, stackOf('shelf:same'));
    expect(after).toMatchObject({ status: 'active', error: null });
    expect(idOf(after, 'Shelf')).toBe(supervision);
    expect(await read(supervision)).toMatchObject({
      generation: 0,
      closed_at: null,
    });
    const { changes } = await world.done(
      world.call('post', '/formations/plan', {
        project_id: projectId,
        formation_id: formation,
        ...stackOf('shelf:same'),
      })
    );
    const planned = changes.find((change: { logical_id: string }) => {
      return change.logical_id === 'Shelf';
    });
    expect(planned.action).toBe('update');
    expect(JSON.stringify(planned.changed_properties)).toContain('config');
    expect(JSON.stringify(changes)).not.toContain('shelf:same');
  });

  test('another config is refused, and the supervision stays', async () => {
    const { formation, supervision } = await deployed('shelf:changed');
    const before = await read(supervision);
    const after = await update(formation, stackOf('shelf:changed', { min: 6 }));
    expect(after).toMatchObject({
      status: 'failed',
      error: { code: 'VALIDATION_FAILED', meta: { logical_id: 'Shelf' } },
    });
    expect(await read(supervision)).toEqual(before);
  });

  test('nothing is the config of one whose content was erased', async () => {
    const { formation, supervision } = await deployed('shelf:erased');
    await world.done(world.send(supervision, { type: 'close' }));
    const content = `/supervisions/${supervision}/content`;
    expect((await world.call('delete', content)).status).toBeLessThan(300);
    const after = await update(formation, stackOf('shelf:erased'));
    expect(after.error.code).toBe('VALIDATION_FAILED');
    expect(await teardown(formation)).toEqual({ status: 200, refused: [] });
  });

  test('another content of a kind is refused, of any version', async () => {
    const first = { ...conformanceKind('restock'), key: 'declared' };
    const { id } = await create({
      template: { resources: { Kind: kindResource(first) } },
    });
    for (const more of [{ version: 2 }, { key: 'another' }]) {
      const changed = kindResource({ ...first, ...more });
      const after = await update(id, {
        template: { resources: { Kind: changed } },
      });
      expect(after).toMatchObject({
        status: 'failed',
        error: { code: 'KIND_VERSION_EXISTS', meta: { logical_id: 'Kind' } },
      });
    }
  });
});

describe('what refuses to be removed', () => {
  test('an open action refuses the teardown before anything goes', async () => {
    const subject = 'shelf:acting';
    const { formation, supervision } = await deployed(subject);
    await openAction(supervision, subject);

    expect(await teardown(formation)).toEqual({
      status: 409,
      refused: [['Shelf', 'SUPERVISION_ACTION_OPEN']],
    });
    expect((await read(supervision)).closed_at).toBeNull();
    const { status } = await formationOf(
      world.call('get', `/formations/${formation}`)
    );
    expect(status).toBe('active');

    const plan = await world.done(
      world.call('post', '/formations/plan', {
        project_id: projectId,
        formation_id: formation,
        template: { resources: { Kind: kindResource() } },
      })
    );
    expect(plan.changes).toContainEqual(
      expect.objectContaining({
        logical_id: 'Shelf',
        action: 'delete',
        deletion_blocker: expect.objectContaining({
          code: 'SUPERVISION_ACTION_OPEN',
        }),
      })
    );
  });

  test('who deploys needs the role that closes it', async () => {
    const { formation, supervision } = await deployed('shelf:role');
    const token = await createScopedPrincipal({
      adminToken: world.adminToken,
      projectId,
      username: 'formationsupervisionsdeployer',
      actions: ['*'],
    });
    expect(await teardown(formation, token)).toEqual({
      status: 409,
      refused: [['Shelf', 'SUPERVISION_ROLE_FORBIDDEN']],
    });
    expect((await read(supervision)).closed_at).toBeNull();
  });
});

describe('the config, which a formation never keeps', () => {
  const REFUSED = 'resources.Shelf.properties.config.subject';

  const declaring = (subject: unknown, parameter?: object) => {
    const { template } = stackOf('shelf:declared');
    const { parameters, resources } = template;
    const { properties } = resources.Shelf;
    const config = { ...(properties.config as object), subject };
    return {
      parameters: { ...parameters, ...(parameter && { Subject: parameter }) },
      resources: {
        ...resources,
        Shelf: { ...resources.Shelf, properties: { ...properties, config } },
      } as Resources,
    };
  };

  test.each([
    ['a literal', 'shelf:said', undefined],
    ['text around a parameter', { sub: 'shelf:${P0}' }, undefined],
    ['a parameter that is recorded', { param: 'Subject' }, {}],
    [
      'a parameter with a default',
      { param: 'Subject' },
      { no_echo: true, default: 'shelf:said' },
    ],
    [
      'a parameter with a previous value',
      { param: 'Subject' },
      { no_echo: true, use_previous_value: true },
    ],
  ])('is refused as %s', async (_, subject, parameter) => {
    const errors = await errorsOf(declaring(subject, parameter));
    expect(
      errors.map(({ path }) => {
        return path;
      })
    ).toEqual([REFUSED]);
  });

  test.each([
    ['a no_echo parameter', { param: 'Subject' }, { no_echo: true }],
    ['the id of a resource', { ref: 'Kind' }, undefined],
    ['the SRN of a resource', { srn: 'Kind' }, undefined],
  ])('is taken as %s', async (_, subject, parameter) => {
    expect(await errorsOf(declaring(subject, parameter))).toEqual([]);
  });

  test('a purge leaves it in no table, whatever the deploys came to', async () => {
    const secret = 'sentinel-5d20c7';
    const { formation } = await deployed(secret);
    await update(formation, stackOf(secret, { min: 6 }));
    const taken = await create(stackOf(secret));
    expect(taken.error.code).toBe('SUPERVISION_SUBJECT_TAKEN');
    const kept = await tablesWith(secret);
    expect(kept).toEqual(['supervision_watches', 'supervisions']);

    expect(await teardown(formation)).toEqual({ status: 200, refused: [] });
    await world.done(
      world.call('post', '/supervision-purges', {
        project_id: projectId,
        subject: secret,
      })
    );
    expect(await tablesWith(secret)).toEqual([]);
  });

  test('a refusal is recorded by its words alone', async () => {
    const { error } = await create(stackOf('shelf:invalid', { min: -1 }));
    expect(error).toEqual({
      code: 'SUPERVISION_CONFIG_INVALID',
      message: expect.stringContaining('/min'),
      meta: { logical_id: 'Shelf', resource_type: 'supervision' },
    });
  });
});
