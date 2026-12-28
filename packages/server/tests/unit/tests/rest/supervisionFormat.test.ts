import { digest, type JsonObject } from '@naturali/control';
import { db } from 'src/db';
import { findDue } from 'src/lib/supervisionDue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { pollFor } from '../../fixtures/poll';
import {
  conformanceKind,
  createServiceKey,
  restockConfig,
  sendAsHost,
  wake,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

/** The server goes by what a kind declares, and never by the names it chose. */

const renamed = (names: Record<string, string>): JsonObject => {
  const content = JSON.stringify(conformanceKind('restock')).replace(
    new RegExp(`"(${Object.keys(names).join('|')})"`, 'g'),
    (_, name: string) => {
      return `"${names[name]}"`;
    }
  );
  return { ...JSON.parse(content), key: 'restock-renamed' };
};

describe('the format of a kind', () => {
  let adminToken: string;
  let meterKey: string;
  let projectId: string;
  let subjects = 0;

  const post = async (path: string, body: object, token = adminToken) => {
    const answer = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    return { status: answer.status, body: answer.body };
  };

  const read = async (path: string) => {
    return (await authenticatedTestClient(adminToken).get(`/api/v1${path}`))
      .body;
  };

  const create = (key: string, changes: object = {}) => {
    subjects += 1;
    const id = String(decodeJwtClaims(adminToken).publicId);
    const config = restockConfig({
      subject: `format:${subjects}`,
      person: { type: 'user', id },
    });
    return post('/supervisions', {
      project_id: projectId,
      kind: { key, version: 1 },
      config: { ...config, ...changes },
    });
  };

  beforeAll(async () => {
    ({ adminToken, projectId } = await setupProjectWithUsers({
      prefix: 'supervisionformat',
      policyActions: [],
    }));
    const service = 'meter';
    ({ key: meterKey } = await createServiceKey({
      adminToken,
      projectId,
      service,
    }));
  }, 60_000);

  test('a person is called and answered by any names', async () => {
    const content = renamed({ REVIEW: 'WAIT', WAIT: 'REVIEW', OK: 'HELP' });
    const { key } = content as { key: string };
    await post('/supervision-kinds', { project_id: projectId, content });
    const { body: made } = await create(key, { lead_time: 1 });
    await post(
      '/observations',
      {
        project_id: projectId,
        subject: made.subject,
        name: 'stock.level',
        value: { qty: 1 },
        observed_at: new Date().toISOString(),
      },
      meterKey
    );
    const { record: acted } = await sendAsHost(made);
    expect(acted.record.decision).toMatchObject({
      status: 'ACT',
      effect: 'acts',
    });

    const called = await pollFor({
      read: async () => {
        return (await sendAsHost(made)).record;
      },
      pick: (record) => {
        return record.record.decision.meaning === 'calls' ? record : undefined;
      },
    });
    expect(called.record.decision.status).toBe('WAIT');
    await sendAsHost(made);
    const path = `/supervisions/${made.id}`;
    const { generation, needs_person } = await read(path);
    expect(needs_person).toEqual({
      reason: called.record.decision.reason,
      since: called.record.evaluated_at,
    });

    const input = { outcome: 'cancelled', note: 'closed' };
    const settle = { id: 'end', type: 'settle', input };
    const { body } = await post(`${path}/events`, {
      event: settle,
      expected_generation: generation,
    });
    expect(body.record.record.decision).toMatchObject({
      meaning: 'rests',
      effect: 'settles',
    });
    expect(await read(path)).toMatchObject({
      needs_person: null,
      open_action: null,
    });
    expect(await read(`${path}/audit`)).toMatchObject({ verified: true });
  });

  test('a refusal names the field by its place in the request', async () => {
    const content = conformanceKind('restock');
    await post('/supervision-kinds', { project_id: projectId, content });
    const { body: made } = await create('restock');
    for (const [event, path] of [
      [{ type: 'none' }, '/event'],
      [
        { type: 'settle', input: { outcome: 'done', note: 5 } },
        '/event/input/note',
      ],
    ]) {
      const answer = await post(`/supervisions/${made.id}/preview`, { event });
      const { status, body } = answer;
      expect({ status, problems: body.error.meta.problems }).toEqual({
        status: 400,
        problems: [{ code: 'BAD_VALUE', path, message: expect.any(String) }],
      });
    }
  });

  test('a subject too long is named where it is read, and an empty one is not read', async () => {
    const restock = conformanceKind('restock');
    const [level] = restock.inputs as JsonObject[];
    const observation = { subject: { var: 'config.twin' }, name: 'level' };
    const config = restock.config as { properties: JsonObject };
    const properties = { ...config.properties, twin: { type: 'string' } };
    const content = {
      ...restock,
      key: 'restock-twin',
      inputs: [level, { ...level, name: 'twin', observation }],
      config: { ...config, properties },
    };
    await post('/supervision-kinds', { project_id: projectId, content });
    const long = 'x'.repeat(513);
    for (const [changes, path] of [
      [{ subject: long, twin: long }, '/subject'],
      [{ twin: long }, '/inputs/1/observation/subject'],
    ] as const) {
      const { status, body } = await create('restock-twin', changes);
      expect({ status, problems: body.error.meta.problems }).toEqual({
        status: 422,
        problems: [{ code: 'TOO_LONG', path, message: expect.any(String) }],
      });
    }

    const { body: made } = await create('restock-twin', { twin: '' });
    const watches = await db.SupervisionWatch.findAll({
      include: [
        {
          model: db.Supervision,
          as: 'supervision',
          where: { publicId: made.id },
        },
      ],
    });
    expect(
      watches.map(({ subject }) => {
        return subject;
      })
    ).toEqual([made.subject]);
  });

  test('whoever may observe a reading for any input wakes it', async () => {
    const restock = conformanceKind('restock');
    const [level] = restock.inputs as JsonObject[];
    const roles = restock.roles as JsonObject;
    const content = {
      ...restock,
      key: 'restock-watched',
      roles: { ...roles, auditor: roles.meter },
      inputs: [level, { ...level, name: 'twin', observer: 'auditor' }],
    };
    await post('/supervision-kinds', { project_id: projectId, content });
    const { roles: held } = restockConfig({
      subject: '',
      person: {
        type: 'user',
        id: String(decodeJwtClaims(adminToken).publicId),
      },
    });
    const auditor = [{ type: 'service', id: 'auditor' }];
    const { body: made } = await create('restock-watched', {
      roles: { ...(held as JsonObject), auditor },
    });
    const { id } = await db.Supervision.findOne({
      where: { publicId: made.id },
      rejectOnEmpty: true,
    });
    const watches = await db.SupervisionWatch.findAll({
      where: { supervisionId: id },
    });
    expect(
      watches.map(({ observers }) => {
        return observers;
      })
    ).toEqual([['service:meter', 'service:auditor']]);
  });

  test.each([
    ['control/3', 'supervision/3'],
    ['control/9', 'supervision/9'],
  ])(
    '%s decides nothing here, and stays due for who knows it',
    async (evaluator, format) => {
      const content = conformanceKind('restock');
      const key = `restock-${evaluator.at(-1)}`;
      Object.assign(content, { key });
      const other = { ...content, evaluator };
      await post('/supervision-kinds', { project_id: projectId, content });
      const { body: made } = await create(key);
      await db.sequelize.transaction(async (transaction) => {
        await db.sequelize.query(
          `SET LOCAL session_replication_role = replica;
         UPDATE supervision_kind_versions SET content = :content, digest = :digest
          WHERE public_id = :kind;
         UPDATE supervisions SET creator = NULL, creator_salt = NULL
          WHERE public_id = :id`,
          {
            replacements: {
              content: JSON.stringify(other),
              digest: digest(other),
              kind: made.kind.id,
              id: made.id,
            },
            transaction,
          }
        );
      });

      const path = `/supervisions/${made.id}`;
      const event = { type: 'close' };
      const answers = [
        await create(key),
        await post(`${path}/preview`, { event }),
        await post(`${path}/events`, {
          event: { id: 'end', ...event },
          expected_generation: 0,
        }),
      ];
      const refusal = 'SUPERVISION_KIND_UNSUPPORTED';
      for (const { status, body } of answers) {
        expect([status, body.error?.code]).toEqual([409, refusal]);
      }
      await expect(wake(made.id)).rejects.toMatchObject({ code: refusal });
      expect(await findDue({ limit: 100 })).toContainEqual(
        expect.objectContaining({ public_id: made.id })
      );
      expect(await read(path)).toMatchObject({ generation: 0 });
      expect(await read(`${path}/audit`)).toMatchObject({
        verified: false,
        diverged: { at: 1, reason: 'kind' },
      });
      const { text } = await authenticatedTestClient(adminToken).get(
        `/api/v1${path}/export`
      );
      const header = JSON.parse(text);
      expect(header).toMatchObject({ format, kind: other });
      expect(header).not.toHaveProperty('creator');
    }
  );
});
