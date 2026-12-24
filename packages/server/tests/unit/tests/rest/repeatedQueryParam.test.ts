import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

describe('a query parameter sent twice', () => {
  let userToken: string;
  let projectId: string;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'repeated-query',
      policyActions: [
        'actors:ListActors',
        'traces:ListTraces',
        'tools:ListTools',
      ],
    });
    userToken = setup.userToken;
    projectId = setup.projectId;
  });

  const get = (args: { path: string; repeated: Record<string, string[]> }) => {
    const params = new URLSearchParams({ project_id: projectId });
    for (const [name, values] of Object.entries(args.repeated)) {
      for (const value of values) params.append(name, value);
    }
    return authenticatedTestClient(userToken).get(
      `/api/v1/${args.path}?${params}`
    );
  };

  describe.each([
    { path: 'actors', name: 'agent_id' },
    { path: 'traces', name: 'actor_id' },
    { path: 'tools', name: 'limit' },
  ])('GET /api/v1/$path ?$name twice', ({ path, name }) => {
    test('is refused naming the parameter (400)', async () => {
      const res = await get({ path, repeated: { [name]: ['1', '2'] } });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta.parameter).toBe(name);
    });
  });

  test('an array-typed parameter keeps accepting repeats (200)', async () => {
    const res = await get({
      path: 'tools',
      repeated: { ids: ['tool_a', 'tool_b'] },
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});
