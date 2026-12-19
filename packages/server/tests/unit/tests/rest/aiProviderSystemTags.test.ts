import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

describe('POST /api/v1/ai-providers', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'aipsystags',
      policyActions: [
        'ai-providers:CreateAiProvider',
        'ai-providers:GetAiProvider',
        'ai-providers:UpdateAiProvider',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
  });

  describe('system_tags', () => {
    const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';
    let previousPrefix: string | undefined;

    beforeEach(() => {
      previousPrefix = process.env[PREFIX_ENV];
      process.env[PREFIX_ENV] = 'billing_';
    });

    afterEach(() => {
      if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
      else process.env[PREFIX_ENV] = previousPrefix;
    });

    const create = (args: { token: string; systemTags: unknown }) => {
      return authenticatedTestClient(args.token)
        .post('/api/v1/ai-providers')
        .send({
          project_id: projectId,
          name: 'Classified',
          provider: 'openai',
          default_model: 'gpt-4o',
          system_tags: args.systemTags,
        });
    };

    test('the operator classifies a provider at create', async () => {
      const response = await create({
        token: adminToken,
        systemTags: { billing_class: 'platform' },
      });

      expect(response.status).toBe(201);
      expect(response.body.id).toBeDefined();
      expect(response.body.system_tags).toEqual({
        billing_class: 'platform',
      });
      const read = await authenticatedTestClient(adminToken).get(
        `/api/v1/ai-providers/${response.body.id}`
      );
      expect(read.body.system_tags).toEqual({ billing_class: 'platform' });
    });

    test('403 for a credential that may create providers, as on the system-tags write', async () => {
      const created = await create({ token: adminToken, systemTags: {} });
      const put = await authenticatedTestClient(userToken)
        .put(`/api/v1/ai-providers/${created.body.id}/system-tags`)
        .send({ billing_class: 'platform' });

      const response = await create({
        token: userToken,
        systemTags: { billing_class: 'platform' },
      });

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe(put.body.error.code);
    });

    test('400 for a key outside the prefix', async () => {
      const response = await create({
        token: adminToken,
        systemTags: { other: 'platform' },
      });

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400 for a value that is not a string', async () => {
      const response = await create({
        token: adminToken,
        systemTags: { billing_class: ['platform'] },
      });

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });
  });
});
