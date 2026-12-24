import type { JsonObject } from '@naturali/control';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { conformanceKind } from '../../fixtures/supervisions';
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

    const changed = { ...content, statuses: ['OK', 'ACT', 'REVIEW', 'WAIT'] };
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
