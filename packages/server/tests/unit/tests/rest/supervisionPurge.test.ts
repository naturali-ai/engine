import { db } from 'src/db';

import { asWire, captureEvents } from '../../fixtures/eventCapture';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { pollFor } from '../../fixtures/poll';
import {
  setupSupervisedProject,
  tablesWith,
} from '../../fixtures/supervisionContent';
import {
  auditOutside,
  conformanceKind,
  restockConfig,
  sendAsHost,
  setBehind,
  wake,
} from '../../fixtures/supervisions';

/** What erasing does to a hold, and at once with others, is in their tests. */

type World = Awaited<ReturnType<typeof setupSupervisedProject>>;

let world: World;
let projectId: string;
let by: object;

const erase = (id: string) => {
  return world.call('delete', `/supervisions/${id}/content`);
};

const purge = (subject: string, route = '') => {
  return world.call('post', `/supervision-purges${route}`, {
    project_id: projectId,
    subject,
  });
};

const get = (route: string, query?: object) => {
  return world.done(world.call('get', route, query));
};

const exported = async (id: string): Promise<string> => {
  return (await world.call('get', `/supervisions/${id}/export`)).text;
};

/** The opening and two records: the digests hold, and nobody decides again. */
const ERASED = { verified: false, diverged: null, unverifiable: [0, 1, 2] };
const ERASED_OUTSIDE = {
  code: 3,
  said: 'the chain of 2 generations holds, but cannot be redone at: the opening, 1, 2',
};

beforeAll(async () => {
  world = await setupSupervisedProject('supervisionpurge');
  ({ projectId } = world);
  by = {
    content_redacted_by_principal_type: 'user',
    content_redacted_by_principal_id: decodeJwtClaims(world.adminToken)
      .publicId,
    content_redacted_by_acts_for: null,
  };
  await world.done(
    world.call('post', '/supervision-kinds', {
      project_id: projectId,
      content: conformanceKind('restock'),
    })
  );
}, 60_000);

describe('DELETE /api/v1/supervisions/{supervision_id}/content', () => {
  test('erases what it was given and decided, and keeps that it was', async () => {
    const id = await world.closed('erase:one', 'the change');
    const before = await get(`/supervisions/${id}`);
    const { data: records } = await get(`/supervisions/${id}/records`);

    const after = await world.done(erase(id));

    expect(after).toEqual({
      ...before,
      subject: null,
      config: null,
      memory: null,
      state: null,
      content_redacted_at: expect.any(String),
      ...by,
    });
    expect(await get(`/supervisions/${id}`)).toEqual(after);
    expect((await get(`/supervisions/${id}/records`)).data).toEqual(
      records.map(({ generation, record }: Record<string, unknown>) => {
        return {
          generation,
          record,
          event: { id: null, input: null, principal: null },
          action: null,
          memory: null,
          content_redacted_at: after.content_redacted_at,
          ...by,
        };
      })
    );
  });

  test('its chain still holds, here and outside', async () => {
    const id = await world.closed('erase:chain');
    await world.done(erase(id));

    expect(await get(`/supervisions/${id}/audit`)).toMatchObject(ERASED);
    const text = await exported(id);
    const [header, ...entries] = text
      .trimEnd()
      .split('\n')
      .map((line) => {
        return JSON.parse(line);
      });
    expect(header).toMatchObject({ content: {}, salts: {} });
    expect(header).not.toHaveProperty('config');
    expect(header).not.toHaveProperty('config_salt');
    expect(entries).toEqual([
      expect.objectContaining({ content: {}, salts: {} }),
      expect.objectContaining({ content: {}, salts: {} }),
    ]);
    expect(await auditOutside(text)).toEqual(ERASED_OUTSIDE);
  });

  test.each([
    ['its head', `head = 'another'`, { at: 3, reason: 'head' }],
    ['its status', `status = 'OK'`, { at: 2, reason: 'supervision' }],
    ['its end', `closed_at = now()`, { at: 2, reason: 'supervision' }],
  ])('an audit still finds %s altered', async (_, change, diverged) => {
    const id = await world.closed(`erase:altered:${change}`);
    await world.done(erase(id));
    await setBehind(change, id);
    const verdict = await get(`/supervisions/${id}/audit`);
    expect(verdict.diverged).toEqual(diverged);
  });

  test('one the previous release created keeps what commits to its creator', async () => {
    const id = await world.closed('erase:older');
    const [header] = (await exported(id)).split('\n');
    await setBehind('creator_commitment = NULL', id);
    expect((await exported(id)).split('\n')[0]).toBe(header);
    await world.done(erase(id));
    const [erased] = (await exported(id)).split('\n');
    expect(JSON.parse(erased).creator).toEqual(JSON.parse(header).creator);
    expect(await get(`/supervisions/${id}/audit`)).toMatchObject(ERASED);
  });

  test('is announced once, by ids alone, and done again changes nothing', async () => {
    const id = await world.closed('erase:twice');
    let first: { content_redacted_at: string; head: string } | undefined;
    const events = await captureEvents({
      type: 'supervisions.content_purged',
      where: ({ resourceId }) => {
        return resourceId === id;
      },
      settle: true,
      action: async () => {
        first = await world.done(erase(id));
        expect(await world.done(erase(id))).toEqual(first);
      },
    });
    expect(
      events.map(({ data }) => {
        return asWire(data);
      })
    ).toEqual([
      {
        id,
        project_id: projectId,
        generation: 2,
        digest: first?.head,
        status: 'CLOSED',
      },
    ]);
  });

  test('409 while it is open, and nothing is erased', async () => {
    const { id } = await world.open('erase:open');
    const before = await get(`/supervisions/${id}`);
    const { status, body } = await erase(id);
    expect({ status, ...body.error }).toMatchObject({
      status: 409,
      code: 'SUPERVISION_OPEN',
      meta: { supervision_ids: [id] },
    });
    expect(await get(`/supervisions/${id}`)).toEqual(before);
  });

  test('decides nothing more: not an event sent again, nor the clock', async () => {
    const id = await world.closed('erase:again', 'one', 'sent-twice');
    const again = () => {
      return world.refusal(world.propose(id, 'one', 'sent-twice'));
    };
    expect(await again()).toEqual({ status: 200, code: undefined });
    await world.done(erase(id));
    expect(await again()).toEqual({ status: 409, code: 'SUPERVISION_CLOSED' });
    expect(await wake(id)).toBeNull();
    expect((await get(`/supervisions/${id}`)).generation).toBe(2);
  });

  test('one of a kind nobody here decides ends as it is erased', async () => {
    const { id } = await world.open('erase:unknown');
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(
        `SET LOCAL session_replication_role = replica;
         WITH kind AS (
           INSERT INTO supervision_kind_versions
             (public_id, project_id, key, version, content, digest, created_at)
           SELECT 'sup_kd_' || substr(md5(:id), 1, 16), project_id, key, 9,
                  jsonb_set(content::jsonb, '{evaluator}', '"control/9"'),
                  'unknown', created_at
             FROM supervision_kind_versions
            WHERE id = (SELECT kind_version_id FROM supervisions
                         WHERE public_id = :id)
           RETURNING id)
         UPDATE supervisions SET kind_version_id = (SELECT id FROM kind)
          WHERE public_id = :id`,
        { replacements: { id }, transaction }
      );
    });
    expect(await world.refusal(world.propose(id))).toMatchObject({
      code: 'SUPERVISION_KIND_UNSUPPORTED',
    });
    const erased = await world.done(erase(id));
    expect(erased).toMatchObject({ subject: null, needs_person: null });
    expect(erased.closed_at).toBe(erased.content_redacted_at);
    await world.open('erase:unknown');
  });
});

describe('POST /api/v1/supervision-purges', () => {
  /** What subscribes to every event of theirs, and keeps what it was sent. */
  const subscribe = async () => {
    const { id: target_id } = await world.done(
      world.call('post', '/orchestrations', {
        project_id: projectId,
        name: 'echo',
        nodes: [{ id: 'noop', type: 'transform', expression: 42 }],
        edges: [],
      })
    );
    const { id: policy } = await world.done(
      world.call('post', '/policies', {
        document: { statement: [{ effect: 'Allow', action: ['*'] }] },
      })
    );
    const events = ['supervisions.*', 'observations.*'];
    const project = { project_id: projectId, policy_ids: [policy], events };
    await world.done(
      world.call('post', '/triggers', {
        ...{ ...project, name: 'told', type: 'event' },
        ...{ target_type: 'orchestration', target_id },
      })
    );
    await world.done(
      world.call('post', '/webhooks', {
        ...{ ...project, name: 'told', url: 'https://example.com/hook' },
      })
    );
  };

  test('leaves the content in no table', async () => {
    await subscribe();
    const secret = 'sentinel-7f3a91';
    const id = await world.closed(secret, `change ${secret}`, `id ${secret}`);
    const { id: reading } = await world.observe(secret, {
      value: { note: secret },
      revision: `r ${secret}`,
      causation: `c ${secret}`,
      idempotency_key: `k ${secret}`,
    });
    // Each was told, so what they kept is searched too.
    for (const table of ['webhook_deliveries', 'trigger_firings']) {
      for (const told of [id, reading]) {
        await pollFor({
          read: () => {
            return tablesWith(told);
          },
          pick: (tables) => {
            return tables.includes(table) || undefined;
          },
        });
      }
    }
    expect(await tablesWith(secret)).toEqual([
      'observation_streams',
      'observations',
      'supervision_records',
      'supervision_watches',
      'supervisions',
    ]);

    expect(await world.done(purge(secret))).toEqual({
      project_id: projectId,
      supervisions: 1,
      observations: 1,
    });

    expect(await tablesWith(secret)).toEqual([]);
  });

  test('erases who reads it, whatever their own subject', async () => {
    const own = await world.closed('subject:own');
    const other = await world.closed('subject:other');
    const row = await db.Supervision.findOne({
      where: { publicId: other },
      rejectOnEmpty: true,
    });
    await db.SupervisionWatch.create({
      supervisionId: row.id,
      projectId: row.projectId,
      subject: 'subject:own',
      name: 'change.applied',
      observerIdentity: 'service:meter',
    });
    expect(await world.done(purge('subject:own', '/preview'))).toEqual({
      project_id: projectId,
      supervisions: 2,
      observations: 0,
      open_supervisions: [],
      legal_hold: false,
    });
    expect(await world.done(purge('subject:own'))).toMatchObject({
      supervisions: 2,
    });
    for (const id of [own, other]) {
      expect(await get(`/supervisions/${id}`)).toMatchObject({
        subject: null,
        ...by,
      });
    }
  });

  test('409 while one that reads it is open, and nothing is erased', async () => {
    const past = await world.closed('subject:open');
    const { id } = await world.open('subject:open');
    const { id: reading } = await world.observe('subject:open');
    expect(await world.done(purge('subject:open', '/preview'))).toMatchObject({
      supervisions: 2,
      observations: 1,
      open_supervisions: [id],
    });
    const { status, body } = await purge('subject:open');
    expect({ status, ...body.error }).toMatchObject({
      status: 409,
      code: 'SUPERVISION_OPEN',
      meta: { supervision_ids: [id] },
    });
    for (const route of [`/supervisions/${past}`, `/observations/${reading}`]) {
      expect(await get(route)).toMatchObject({
        subject: 'subject:open',
        content_redacted_at: null,
      });
    }
  });

  test('of a subject nobody knows erases nothing', async () => {
    expect(await world.done(purge('subject:none'))).toMatchObject({
      supervisions: 0,
      observations: 0,
    });
  });

  test('an erased observation keeps its place, and the next begins a stream', async () => {
    const subject = 'subject:stream';
    const sent = world.observation(subject, {
      value: { n: 1 },
      idempotency_key: 'reading',
    });
    const record = (body: object) => {
      return world.call('post', '/observations', body, world.meter.key);
    };
    const first = await world.done(record(sent));
    await world.done(purge(subject));

    const erased = await get(`/observations/${first.id}`);
    expect(erased).toEqual({
      ...first,
      subject: null,
      value: null,
      observer: null,
      content_redacted_at: expect.any(String),
      ...by,
    });
    const taken = world.observation(subject, { value: undefined });
    const query = { project_id: projectId, subject };
    expect((await get('/observations', query)).data).toEqual([]);

    expect(
      await world.refusal(record({ ...taken, withdraws: first.id }))
    ).toEqual({ status: 409, code: 'OBSERVATION_WITHDRAW_INVALID' });
    const next = await world.done(record(sent));
    expect(next.stream_seq).toBe(1);
    expect(next.stream_id).not.toBe(first.stream_id);
  });

  test('of the code an erased row has instead erases nothing', async () => {
    const subject = 'subject:code';
    const id = await world.closed(subject);
    await world.observe(subject);
    await world.done(purge(subject));
    const [[{ code }], [{ code: stream }]] = await Promise.all(
      [
        `SELECT subject AS code FROM supervisions WHERE public_id = '${id}'`,
        `SELECT subject AS code FROM observation_streams ORDER BY id DESC LIMIT 1`,
      ].map(async (sql) => {
        const [rows] = await db.sequelize.query(sql);
        return rows as { code: string }[];
      })
    );
    for (const erased of [code, stream]) {
      expect(erased).toMatch(/^erased:/);
      expect(await world.done(purge(erased))).toMatchObject({
        supervisions: 0,
        observations: 0,
      });
    }
  });

  test('who read an erased observation is still audited', async () => {
    const subject = 'subject:read';
    const person = {
      type: 'user',
      id: String(decodeJwtClaims(world.adminToken).publicId),
    };
    const name = 'stock.level';
    const { id } = await world.done(
      world.call('post', '/supervisions', {
        project_id: projectId,
        kind: { key: 'restock', version: 1 },
        config: restockConfig({ subject, person }),
      })
    );
    await world.observe(subject, { name, value: { qty: 7 } });
    await sendAsHost({ id });
    await world.done(world.send(id, { type: 'close' }, 1));
    await world.done(purge(subject));

    expect(await get(`/supervisions/${id}/audit`)).toMatchObject(ERASED);
    const text = await exported(id);
    expect(JSON.parse(text.split('\n')[1]).observations).toEqual([
      { observation_id: expect.any(String) },
    ]);
    expect(await auditOutside(text)).toEqual(ERASED_OUTSIDE);
  });

  test.each([{}, { subject: '' }, { subject: 'a', principal: 'b' }])(
    '400 for %j',
    async (body) => {
      const answer = world.call('post', '/supervision-purges', {
        project_id: projectId,
        ...body,
      });
      expect(await world.refusal(answer)).toMatchObject({ status: 400 });
    }
  );
});
