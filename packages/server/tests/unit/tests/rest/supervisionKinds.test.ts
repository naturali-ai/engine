import { canonicalJson, digest, type JsonObject } from '@naturali/control';
import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollFor } from '../../fixtures/poll';
import {
  CONFORMANCE_KINDS,
  conformanceKind,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

const RESTOCK = conformanceKind('restock');

describe('Supervision kinds', () => {
  let projectId: string;
  let userToken: string;

  beforeAll(async () => {
    ({ projectId, userToken } = await setupProjectWithUsers({
      prefix: 'supervisionkinds',
      policyActions: [
        'supervisions:PublishSupervisionKind',
        'supervisions:ListSupervisionKinds',
        'supervisions:GetSupervisionKind',
      ],
    }));
  }, 60_000);

  const post = (path: string, body: object) => {
    return authenticatedTestClient(userToken).post(`/api/v1${path}`).send(body);
  };

  const get = (path: string, query: object = {}) => {
    return authenticatedTestClient(userToken)
      .get(`/api/v1${path}`)
      .query(query);
  };

  const created = async (request: ReturnType<typeof post>) => {
    const { status, body } = await request;
    expect({ status, error: body.error }).toEqual({ status: 201 });
    return body;
  };

  const lockWaiters = async () => {
    const [rows] = await db.sequelize.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
    );
    return rows;
  };

  const codeOf = (response: Awaited<ReturnType<typeof post>>) => {
    return { status: response.status, code: response.body.error?.code };
  };

  test('a version is published once, and the same content again is it', async () => {
    const content = { ...RESTOCK, key: 'restock-again' };
    const body = { project_id: projectId, content };
    const kind = await created(post('/supervision-kinds', body));
    expect(kind).toMatchObject({
      key: 'restock-again',
      version: 1,
      digest: expect.stringMatching(/^sha256:/),
      content,
    });

    const again = await post('/supervision-kinds', body);
    expect([again.status, again.body]).toEqual([200, kind]);

    const statuses = { ...(RESTOCK.statuses as JsonObject), MORE: 'waits' };
    const changed = { ...content, statuses };
    const other = await post('/supervision-kinds', {
      ...body,
      content: changed,
    });
    expect(codeOf(other)).toEqual({
      status: 409,
      code: 'KIND_VERSION_EXISTS',
    });
    expect(other.body.error.meta).toEqual({ kind_id: kind.id });
  });

  test.each(CONFORMANCE_KINDS)(
    'the kind %s is published as it was sent',
    async (name) => {
      const content = conformanceKind(name);
      const { id } = await created(
        post('/supervision-kinds', { project_id: projectId, content })
      );
      const { status, body } = await get(`/supervision-kinds/${id}`);
      expect(status).toBe(200);
      expect(body.digest).toBe(digest(content));
      expect(body.content).toEqual(content);
    }
  );

  test('the longest kind the format takes is published', async () => {
    const reasons = { ...(RESTOCK.reasons as JsonObject) };
    const content = { ...RESTOCK, key: 'restock-longest', reasons };
    const room = () => {
      return 256 * 1024 - Buffer.byteLength(canonicalJson(content));
    };
    for (let index = 0; room() > 1; index += 1) {
      const name = `pad_${index}`;
      reasons[name] = '';
      reasons[name] = 'x'.repeat(Math.min(1024, room()));
    }
    await created(
      post('/supervision-kinds', { project_id: projectId, content })
    );
    expect(room()).toBe(0);
  });

  test('concurrent publications of one content publish it once', async () => {
    const content = { ...RESTOCK, key: 'restock-raced' };
    const answers = await Promise.all(
      Array.from({ length: 4 }, () => {
        return post('/supervision-kinds', { project_id: projectId, content });
      })
    );
    const ids = answers.map(({ body }) => {
      return body.id;
    });
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^sup_kd_/);
  });

  test.each([
    ['is it with the same content', {}, 200],
    ['is refused with another', { statuses: { OK: 'answers' } }, 409],
  ])('a version published meanwhile %s', async (_, change, status) => {
    const content = { ...RESTOCK, key: `restock-meanwhile-${status}` };
    const { id } = await db.Project.findOne({
      where: { publicId: projectId },
      rejectOnEmpty: true,
    });
    let answer: Promise<Awaited<ReturnType<typeof post>>> | undefined;
    const winner = await db.sequelize.transaction(async (transaction) => {
      const row = await db.SupervisionKindVersion.create(
        {
          projectId: id,
          key: content.key,
          version: 1,
          content: { ...content, ...change },
          digest: digest({ ...content, ...change }),
          createdAt: new Date(),
        },
        { transaction }
      );
      answer = Promise.resolve(
        post('/supervision-kinds', { project_id: projectId, content })
      );
      await pollFor({
        read: lockWaiters,
        pick: (waiters) => {
          return waiters.length > 0 || undefined;
        },
      });
      return row;
    });
    const res = await answer;
    expect(res?.status).toBe(status);
    expect(res?.body.id ?? res?.body.error.meta.kind_id).toBe(winner.publicId);
  });

  test('422 with every reason a content is no kind', async () => {
    const { roles: _roles, ...content } = RESTOCK;
    const res = await post('/supervision-kinds', {
      project_id: projectId,
      content,
    });
    expect(codeOf(res)).toEqual({ status: 422, code: 'KIND_INVALID' });
    expect(res.body.error.meta.problems[0]).toEqual({
      code: expect.stringMatching(/^[A-Z_]+$/),
      path: expect.any(String),
      message: expect.any(String),
    });
  });

  test('lists the versions of a key without their content', async () => {
    const second = { ...RESTOCK, key: 'restock-two', version: 2 };
    for (const content of [{ ...second, version: 1 }, second]) {
      await created(
        post('/supervision-kinds', { project_id: projectId, content })
      );
    }
    const { body } = await get('/supervision-kinds', {
      project_id: projectId,
      key: 'restock-two',
    });
    expect(
      body.data.map(({ version, content }: JsonObject) => {
        return { version, content };
      })
    ).toEqual([{ version: 2 }, { version: 1 }]);

    const one = await get(`/supervision-kinds/${body.data[0].id}`);
    expect(one.body.content).toEqual(second);
  });
});
