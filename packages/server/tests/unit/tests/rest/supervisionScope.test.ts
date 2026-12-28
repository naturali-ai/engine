import { db } from 'src/db';
import { stopActions } from 'src/lib/actionStops';
import { lockForTransaction } from 'src/lib/advisoryLocks';
import type { Transaction } from 'src/lib/dbTransaction';
import { writeInProject } from 'src/lib/projectHold';
import { findDue } from 'src/lib/supervisionDue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import {
  conformanceKind,
  createServiceKey,
  sendAsHost,
  wake,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

/**
 * Two projects with the same subject, name and services. Whatever one of them
 * holds, reads or counts must not reach the other.
 */

type Side = { projectId: string; meter: string };
type Supervised = { id: string; subject: string };

const MAX_READERS = 10_000;

let seq = 0;
const newSubject = () => {
  seq += 1;
  return `scope:${seq}`;
};

describe('supervisions of two projects', () => {
  let adminToken: string;
  let mine: Side;
  let neighbour: Side;

  const post = async (path: string, body: object, token = adminToken) => {
    const { status, body: answer } = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    return { status, body: answer };
  };

  const done = async (...args: Parameters<typeof post>) => {
    const { status, body } = await post(...args);
    expect({ status, error: body.error }).toEqual({
      status: expect.any(Number),
    });
    return body;
  };

  const create = ({ projectId }: Side, subject: string) => {
    const admin = [
      { type: 'user', id: String(decodeJwtClaims(adminToken).publicId) },
    ];
    return post('/supervisions', {
      project_id: projectId,
      kind: { key: 'restock', version: 1 },
      config: {
        subject,
        min: 5,
        restock_level: 10,
        target: 20,
        lead_time: 3600,
        max_silence: 600,
        roles: {
          meter: [{ type: 'service', id: 'meter' }],
          buyer: [{ type: 'service', id: 'buyer' }],
          reviewer: admin,
          provisioner: admin,
        },
      },
    });
  };

  const supervise = async (
    side: Side,
    subject: string
  ): Promise<Supervised> => {
    const { status, body } = await create(side, subject);
    expect(status).toBe(201);
    return body;
  };

  const level = (
    { projectId, meter }: Side,
    subject: string,
    qty: number,
    name = 'stock.level'
  ) => {
    const reading = {
      project_id: projectId,
      subject,
      name,
      value: { qty },
      observed_at: new Date().toISOString(),
    };
    return done('/observations', reading, meter);
  };

  const stop = async ({ projectId }: Side): Promise<string> => {
    const body = { project_id: projectId, reason: 'wrong prices' };
    return (await done('/action-stops', body)).id;
  };

  const release = (id: string) => {
    return done(`/action-stops/${id}/release`, {});
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'supervisionscope',
      policyActions: [],
      createOtherProject: true,
    });
    ({ adminToken } = setup);
    const enter = async (projectId: string): Promise<Side> => {
      const content = conformanceKind('restock');
      await done('/supervision-kinds', { project_id: projectId, content });
      const service = 'meter';
      const key = await createServiceKey({ adminToken, projectId, service });
      return { projectId, meter: key.key };
    };
    mine = await enter(setup.projectId);
    neighbour = await enter(setup.otherProjectId as string);
  }, 60_000);

  test('a decision reads only the readings of its project', async () => {
    const { id, subject } = await supervise(mine, newSubject());
    const reading = await level(mine, subject, 15);
    await level(neighbour, subject, 1);
    const { record } = (await sendAsHost({ id })).record;
    expect(record.decision.reason).toBe('level_ok');
    expect(
      record.inputs.flatMap(({ candidates }) => {
        return candidates.map(({ observation_id }) => {
          return observation_id;
        });
      })
    ).toEqual([reading.id]);
  });

  test('it says it saw only the streams of its project', async () => {
    const { id, subject } = await supervise(mine, newSubject());
    const { stream_id } = await level(mine, subject, 15);
    await level(neighbour, subject, 15);
    const { record } = (await sendAsHost({ id })).record;
    expect(record.seen).toEqual({ [stream_id]: 1 });
  });

  test('a reading wakes only who watches its name in its project', async () => {
    const subject = newSubject();
    const own = await supervise(mine, subject);
    const other = await supervise(neighbour, subject);
    await level(mine, subject, 15);
    await level(neighbour, subject, 15);
    expect(await wake(own.id)).not.toBeNull();
    expect(await wake(other.id)).not.toBeNull();

    await level(neighbour, subject, 14);
    await level(mine, subject, 14, 'stock.other');
    expect(await wake(own.id)).toBeNull();
    expect(await wake(other.id)).not.toBeNull();
  });

  test('a stop holds only its project, and so does its release', async () => {
    const subject = newSubject();
    const { id } = await supervise(mine, subject);
    await level(mine, subject, 1);
    const [own, other] = [await stop(mine), await stop(neighbour)];
    const held = (await sendAsHost({ id })).record;
    expect(held.record.stop).toEqual({ id: own });

    await release(own);
    const due = await findDue({ limit: 100 });
    expect(
      due.map(({ public_id }) => {
        return public_id;
      })
    ).toContain(id);
    const { record } = (await wake(id))!;
    expect(record.record).toMatchObject({
      decision: { status: 'ACT' },
      stop: null,
    });

    await release(other);
    await release(await stop(neighbour));
    await done(`/projects/${neighbour.projectId}/pause`, { reason: 'anomaly' });
    const { body } = await authenticatedTestClient(adminToken).get(
      `/api/v1/supervisions/${id}`
    );
    await done(`/projects/${neighbour.projectId}/resume`, {});
    expect(body.pending_action).toMatchObject({ generation: 2 });
  });

  test.each([
    '/supervision-kinds',
    '/supervisions',
    '/action-stops',
    '/observations',
  ])('GET %s lists only its project', async (path) => {
    const subject = newSubject();
    for (const side of [mine, neighbour]) {
      await supervise(side, subject);
      await level(side, subject, 15);
      await release(await stop(side));
    }
    const { body } = await authenticatedTestClient(adminToken)
      .get(`/api/v1${path}`)
      .query({
        project_id: mine.projectId,
        limit: 100,
        ...(path === '/observations' && { subject }),
      });
    const projects = body.data.map((each: { project_id: string }) => {
      return each.project_id;
    });
    expect([...new Set(projects)]).toEqual([mine.projectId]);
  });

  test('a deletion of the project under way refuses every write, and none of another', async () => {
    const subject = newSubject();
    const [own, other] = [
      await supervise(mine, subject),
      await supervise(neighbour, subject),
    ];
    const { projectId } = await db.Supervision.findOne({
      where: { publicId: own.id },
      rejectOnEmpty: true,
    });
    const close = async ({ id }: Supervised) => {
      const event = { id: 'close-1', type: 'close' };
      const body = { event, expected_generation: 0 };
      const answer = await post(`/supervisions/${id}/events`, body);
      return [answer.status, answer.body.error?.message];
    };
    const refusal = `Project '${mine.projectId}' not found.`;
    await db.sequelize.transaction(async (transaction) => {
      await lockForTransaction({
        sequelize: db.sequelize,
        transaction,
        namespace: 'projectDeletion',
        id: projectId,
      });
      expect(await close(own)).toEqual([404, refusal]);
      await expect(sendAsHost(own)).rejects.toThrow(refusal);
      expect(await close(other)).toEqual([200, undefined]);
      const scope = { project_id: mine.projectId };
      const content = conformanceKind('four-eyes');
      const writes = await Promise.all([
        create(mine, newSubject()),
        post('/action-stops', { ...scope, reason: 'wrong prices' }),
        post('/supervision-kinds', { ...scope, content }),
      ]);
      for (const { status, body } of writes) {
        expect([status, body.error?.message]).toEqual([404, refusal]);
      }
    });
    expect(await close(own)).toEqual([200, undefined]);
  });

  test('a project deleted just before a write is not found', async () => {
    const admin = authenticatedTestClient(adminToken);
    const { body } = await admin
      .post('/api/v1/projects')
      .send({ name: 'deleted before the write' });
    const project = await db.Project.findOne({
      where: { publicId: body.id },
      rejectOnEmpty: true,
    });
    const ref = { projectId: project.id, projectPublicId: body.id };
    const sender = {
      type: 'user',
      id: 'user_1',
      kind: 'human' as const,
      identity: 'user_1',
      acts_for: null,
    };
    const stop = { reason: 'too late', sender, idempotencyKey: undefined };
    await admin.delete(`/api/v1/projects/${body.id}?force=true`);
    const refusal = `Project '${body.id}' not found.`;
    await expect(stopActions({ ...ref, ...stop })).rejects.toThrow(refusal);
    const write = (transaction: Transaction) => {
      return project.reload({ transaction });
    };
    await expect(writeInProject({ ...ref, write })).rejects.toThrow(refusal);
    const defect = async () => {
      throw new Error('a defect');
    };
    const { projectId } = await db.Supervision.findOne({ rejectOnEmpty: true });
    await expect(
      writeInProject({ ...ref, projectId, write: defect })
    ).rejects.toThrow('a defect');
  });

  test('a stop ends what its project alone decided, even ahead of the clock', async () => {
    /** As it is read, and as the filter finds it. */
    const pending = async ({ id, subject }: Supervised) => {
      const client = authenticatedTestClient(adminToken);
      const { body } = await client.get(`/api/v1/supervisions/${id}`);
      const { body: listed } = await client
        .get('/api/v1/supervisions')
        .query({ subject, pending_action: true });
      return [body.pending_action !== null, listed.data.length === 1];
    };
    const act = async (side: Side) => {
      const made = await supervise(side, newSubject());
      await level(side, made.subject, 1);
      await sendAsHost(made);
      expect(await pending(made)).toEqual([true, true]);
      return made;
    };
    const [own, other] = [await act(mine), await act(neighbour)];
    const decided = new Date(Date.now() + 60_000).toISOString();
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(
        `SET LOCAL session_replication_role = replica;
         UPDATE supervisions SET last_evaluated_at = :decided, memory =
                jsonb_set(memory::jsonb, '{entered_at}', to_jsonb(:decided::text))
          WHERE public_id = :id`,
        { replacements: { id: other.id, decided }, transaction }
      );
    });
    const body = { project_id: neighbour.projectId, reason: 'wrong prices' };
    const { id, created_at } = await done('/action-stops', body);
    expect(created_at < decided).toBe(true);
    await release(id);
    expect(await pending(other)).toEqual([false, false]);
    expect(await pending(own)).toEqual([true, true]);
  });

  test('a key of one project records its own reading in another', async () => {
    const reading = {
      subject: newSubject(),
      name: 'stock.level',
      value: { qty: 1 },
      observed_at: new Date().toISOString(),
      idempotency_key: 'reading-1',
    };
    const recorded = async ({ projectId, meter }: Side) => {
      const body = { project_id: projectId, ...reading };
      const answer = await post('/observations', body, meter);
      return [answer.status, answer.body.project_id];
    };
    expect(await recorded(mine)).toEqual([201, mine.projectId]);
    expect(await recorded(neighbour)).toEqual([201, neighbour.projectId]);
  });

  test('a withdrawal does not say that another project has the reading', async () => {
    const reading = {
      subject: newSubject(),
      name: 'stock.level',
      observed_at: new Date().toISOString(),
    };
    const { id } = await done('/observations', {
      ...reading,
      project_id: neighbour.projectId,
      value: { qty: 1 },
    });
    const withdraw = async ({ projectId, meter }: Side) => {
      const body = { project_id: projectId, ...reading, withdraws: id };
      return (await post('/observations', body, meter)).body.error.code;
    };
    expect(await withdraw(neighbour)).toBe('OBSERVATION_WITHDRAW_FORBIDDEN');
    expect(await withdraw(mine)).toBe('OBSERVATION_WITHDRAW_INVALID');
  });

  describe('how many read a subject and name', () => {
    /** Readers with two observers each, where no trigger opens them again. */
    const fill = async (args: {
      side: Side;
      subject: string;
      readers: number;
      closedAt: Date | null;
    }) => {
      const { side, subject, readers, closedAt } = args;
      const kind = await db.SupervisionKindVersion.findOne({
        include: [
          {
            model: db.Project,
            as: 'project',
            where: { publicId: side.projectId },
          },
        ],
        rejectOnEmpty: true,
      });
      await db.sequelize.transaction(async (transaction) => {
        await db.sequelize.query(
          `SET LOCAL session_replication_role = replica;
           WITH opened AS (
             INSERT INTO supervisions (public_id, project_id, kind_version_id,
               kind_key, subject, config, config_salt, config_digest,
               creator_commitment, created_at, head, memory, last_evaluated_at,
               closed_at)
             SELECT concat_ws('_', 'sup', :project, :readers, n), :project,
                    :kind, 'restock', concat_ws(':', 'reader', :readers, n),
                    '{}', 's', 'd', '{}', now(), 'h', '{}', now(),
                    :closedAt::timestamptz
               FROM generate_series(1, :readers) AS n RETURNING id, project_id)
           INSERT INTO supervision_watches
             (supervision_id, project_id, subject, name, observer_identity)
           SELECT id, project_id, :subject, 'stock.level', observer
             FROM opened, unnest(ARRAY['a', 'b']) AS observer`,
          {
            replacements: {
              project: kind.projectId,
              kind: kind.id,
              readers,
              subject,
              closedAt,
            },
            transaction,
          }
        );
      });
    };

    test('counts the open ones of the project, however many observe', async () => {
      const subject = newSubject();
      const readers = MAX_READERS;
      await fill({ side: mine, subject, readers, closedAt: new Date() });
      await fill({
        side: mine,
        subject,
        readers: readers / 2,
        closedAt: null,
      });
      await fill({ side: neighbour, subject, readers, closedAt: null });
      expect((await create(mine, subject)).status).toBe(201);
      const refused = await create(neighbour, subject);
      expect(refused.body.error.code).toBe('SUPERVISION_READERS_EXCEEDED');
    });
  });
});
