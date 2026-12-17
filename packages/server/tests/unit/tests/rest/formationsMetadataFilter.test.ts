import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * `GET /formations?metadata=` narrows by the stored `metadata` bag before the
 * page is cut, so every page holds up to `limit` matching formations.
 */
describe('GET /api/v1/formations?metadata=', () => {
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  /** Allowed to list formations in `projectId` only. */
  let confinedToken: string;
  let projectId: string;
  let otherProjectId: string;
  const experts: string[] = [];
  const unmarked: string[] = [];

  const deploy = async (args: {
    token: string;
    projectId: string;
    name: string;
    metadata?: Record<string, unknown>;
  }): Promise<string> => {
    const res = await authenticatedTestClient(args.token)
      .post('/api/v1/formations')
      .send({
        project_id: args.projectId,
        name: args.name,
        template: { resources: {} },
        ...(args.metadata === undefined ? {} : { metadata: args.metadata }),
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const list = (args: {
    token: string;
    query: Record<string, string | number>;
  }) => {
    return authenticatedTestClient(args.token)
      .get('/api/v1/formations')
      .query(args.query);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'fmetafilter',
      policyActions: [
        'formations:CreateFormation',
        'formations:ListFormations',
      ],
      createOtherProject: true,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken as string;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId as string;

    const confinedUser = await authenticatedTestClient(adminToken)
      .post('/api/v1/users')
      .send({ username: 'fmetafilterconfined', password: 'confinedpass' });
    const confinedPolicy = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [
            {
              effect: 'Allow',
              action: ['formations:ListFormations'],
              resource: [`srn:project/${projectId}/formation/*`],
            },
          ],
        },
      });
    expect(confinedPolicy.status).toBe(201);
    await authenticatedTestClient(adminToken)
      .put(`/api/v1/users/${confinedUser.body.id}/policies`)
      .send({ policy_ids: [confinedPolicy.body.id] });
    confinedToken = await loginAs('fmetafilterconfined', 'confinedpass');

    for (let i = 0; i < 5; i++) {
      experts.push(
        await deploy({
          token: userToken,
          projectId,
          name: `expert-${i}`,
          metadata: { kind: 'expert', rank: i },
        })
      );
      await deploy({
        token: userToken,
        projectId,
        name: `tool-${i}`,
        metadata: { kind: 'tool' },
      });
      unmarked.push(
        await deploy({ token: userToken, projectId, name: `unmarked-${i}` })
      );
    }
  });

  test('limit=2 pages through exactly the matching formations', async () => {
    const seen: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | null = null;
    do {
      const res = await list({
        token: userToken,
        query: {
          project_id: projectId,
          metadata: JSON.stringify({ kind: 'expert' }),
          limit: 2,
          ...(cursor === null ? {} : { cursor }),
        },
      });
      expect(res.status).toBe(200);
      pageSizes.push(res.body.data.length);
      for (const formation of res.body.data) {
        expect(formation.metadata.kind).toBe('expert');
        seen.push(formation.id);
      }
      cursor = res.body.next_cursor;
    } while (cursor !== null);

    expect(pageSizes).toEqual([2, 2, 1]);
    expect(seen).toEqual(experts);
  });

  test('a value is matched by type, not by spelling', async () => {
    const res = await list({
      token: userToken,
      query: {
        project_id: projectId,
        metadata: JSON.stringify({ rank: '3' }),
      },
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.body.next_cursor).toBeNull();
  });

  test('exists true keeps the formations that hold the key', async () => {
    const res = await list({
      token: userToken,
      query: {
        project_id: projectId,
        metadata: JSON.stringify({ rank: { exists: true } }),
      },
    });

    expect(res.status).toBe(200);
    expect(
      res.body.data.map((f: { id: string }) => {
        return f.id;
      })
    ).toEqual(experts);
  });

  test('exists false keeps the formations without the key', async () => {
    const res = await list({
      token: userToken,
      query: {
        project_id: projectId,
        metadata: JSON.stringify({ kind: { exists: false } }),
      },
    });

    expect(res.status).toBe(200);
    expect(
      res.body.data.map((f: { id: string }) => {
        return f.id;
      })
    ).toEqual(unmarked);
  });

  test('a cursor issued for another filter is refused', async () => {
    const first = await list({
      token: userToken,
      query: {
        project_id: projectId,
        metadata: JSON.stringify({ kind: 'expert' }),
        limit: 1,
      },
    });
    expect(first.body.next_cursor).toEqual(expect.any(String));

    const res = await list({
      token: userToken,
      query: {
        project_id: projectId,
        metadata: JSON.stringify({ kind: 'tool' }),
        cursor: first.body.next_cursor,
      },
    });

    expect(res.status).toBe(400);
  });

  test('a filter matching only formations the caller cannot read is an empty page', async () => {
    await deploy({
      token: adminToken,
      projectId: otherProjectId,
      name: 'hidden-expert',
      metadata: { kind: 'hidden-expert' },
    });

    const res = await list({
      token: confinedToken,
      query: { metadata: JSON.stringify({ kind: 'hidden-expert' }) },
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.body.next_cursor).toBeNull();
  });

  test('a caller permitted in no project gets an empty page', async () => {
    const res = await list({
      token: noPermToken,
      query: { metadata: JSON.stringify({ kind: 'expert' }) },
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  test('unauthenticated returns 401', async () => {
    const res = await testClient
      .get('/api/v1/formations')
      .query({ metadata: JSON.stringify({ kind: 'expert' }) });

    expect(res.status).toBe(401);
  });

  test('no permission on the named project returns 403', async () => {
    const res = await list({
      token: noPermToken,
      query: {
        project_id: projectId,
        metadata: JSON.stringify({ kind: 'expert' }),
      },
    });

    expect(res.status).toBe(403);
  });

  test.each([
    ['not JSON', 'kind=expert'],
    ['not an object', '["expert"]'],
    ['an unknown operator', '{"kind":{"like":"exp"}}'],
    ['exists without a boolean', '{"kind":{"exists":"yes"}}'],
  ])('a filter that is %s returns 400', async (_label, metadata) => {
    const res = await list({
      token: userToken,
      query: { project_id: projectId, metadata },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('a repeated metadata parameter returns 400', async () => {
    const res = await authenticatedTestClient(userToken).get(
      `/api/v1/formations?project_id=${projectId}&metadata=%7B%7D&metadata=%7B%7D`
    );

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });
});
