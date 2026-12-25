import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

describe('POST /api/v1/files body shape', () => {
  let scopedKey: string;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'files-body',
      policyActions: ['files:CreateFile'],
    });
    const res = await authenticatedTestClient(setup.adminToken)
      .post('/api/v1/api-keys')
      .send({ name: 'files-scoped', project_id: setup.projectId });
    expect(res.status).toBe(201);
    scopedKey = res.body.key;
  });

  test('a project-scoped key sending a list is refused and stores nothing', async () => {
    const before = await db.File.count();

    const response = await authenticatedTestClient(scopedKey)
      .post('/api/v1/files')
      .send(['a']);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(await db.File.count()).toBe(before);
  });

  test('an empty list is read as an empty body', async () => {
    const asList = await authenticatedTestClient(scopedKey)
      .post('/api/v1/files')
      .send([]);
    const asObject = await authenticatedTestClient(scopedKey)
      .post('/api/v1/files')
      .send({});

    expect(asList.status).toBe(201);
    expect(asList.status).toBe(asObject.status);
    expect(asList.body.path).toBe(asObject.body.path);
  });

  test('unknown storage fields are still accepted and ignored', async () => {
    const response = await authenticatedTestClient(scopedKey)
      .post('/api/v1/files')
      .send({ filename: 'body-shape.txt', storage_path: '/elsewhere.txt' });

    expect(response.status).toBe(201);
    expect(response.body.path).toBe('/body-shape.txt');
    expect(response.body.storage_path).toBeUndefined();
  });
});
