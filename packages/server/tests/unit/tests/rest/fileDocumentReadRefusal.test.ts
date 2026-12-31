import fs from 'node:fs';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { storageDir } from '../../setupTests';
import { authenticatedTestClient } from '../../testClient';

describe('a denied by-id read of a file or document', () => {
  let userToken: string;
  let outsiderToken: string;
  let fileId: string;
  let documentId: string;
  const unknownFileId = 'file_doesnotexist000';
  const unknownDocumentId = 'doc_doesnotexist000';

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'fdreadrefusal',
      policyActions: ['files:UploadFile', 'documents:CreateDocument'],
      createNoPermUser: false,
    });
    userToken = setup.userToken;
    // A member whose policy concerns the project but grants no file or
    // document action.
    outsiderToken = await createScopedPrincipal({
      adminToken: setup.adminToken,
      projectId: setup.projectId,
      username: 'fdreadrefusaloutsider',
      actions: ['tools:ListTools'],
    });
    const upload = await authenticatedTestClient(userToken)
      .post('/api/v1/files/upload')
      .attach('file', Buffer.from('hidden'), {
        filename: 'hidden.txt',
        contentType: 'text/plain',
      })
      .field('project_id', setup.projectId);
    expect(upload.status).toBe(201);
    fileId = upload.body.id as string;
    const doc = await authenticatedTestClient(userToken)
      .post('/api/v1/documents')
      .send({
        project_id: setup.projectId,
        content: 'hidden',
        filename: 'hidden-document.txt',
      });
    expect(doc.status).toBe(201);
    documentId = doc.body.id as string;
  });

  afterAll(() => {
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  const expectAnsweredAsUnknown = async (args: {
    path: (id: string) => string;
    id: string;
    unknownId: string;
  }) => {
    const refused = await authenticatedTestClient(outsiderToken).get(
      args.path(args.id)
    );
    const unknown = await authenticatedTestClient(outsiderToken).get(
      args.path(args.unknownId)
    );

    expect(unknown.status).toBe(404);
    expect(refused.status).toBe(unknown.status);
    expect(refused.body.error.code).toBe(unknown.body.error.code);
    expect(refused.body.error.message).toBe(
      unknown.body.error.message.replace(args.unknownId, args.id)
    );
  };

  test.each([
    [
      'GET /files/{id}',
      (id: string) => {
        return `/api/v1/files/${id}`;
      },
    ],
    [
      'GET /files/{id}/download',
      (id: string) => {
        return `/api/v1/files/${id}/download`;
      },
    ],
    [
      'GET /files/{id}/download/base64',
      (id: string) => {
        return `/api/v1/files/${id}/download/base64`;
      },
    ],
    [
      'GET /files/{id}/tags',
      (id: string) => {
        return `/api/v1/files/${id}/tags`;
      },
    ],
  ])('%s answers as an unknown file', async (_name, path) => {
    await expectAnsweredAsUnknown({
      path,
      id: fileId,
      unknownId: unknownFileId,
    });
  });

  test.each([
    [
      'GET /documents/{id}',
      (id: string) => {
        return `/api/v1/documents/${id}`;
      },
    ],
    [
      'GET /documents/{id}/status',
      (id: string) => {
        return `/api/v1/documents/${id}/status`;
      },
    ],
    [
      'GET /documents/{id}/tags',
      (id: string) => {
        return `/api/v1/documents/${id}/tags`;
      },
    ],
    [
      'GET /documents/{id}/versions',
      (id: string) => {
        return `/api/v1/documents/${id}/versions`;
      },
    ],
    [
      'GET /documents/{id}/versions/{version}',
      (id: string) => {
        return `/api/v1/documents/${id}/versions/1`;
      },
    ],
    [
      'GET /documents/{id}/relations',
      (id: string) => {
        return `/api/v1/documents/${id}/relations`;
      },
    ],
  ])('%s answers as an unknown document', async (_name, path) => {
    await expectAnsweredAsUnknown({
      path,
      id: documentId,
      unknownId: unknownDocumentId,
    });
  });

  test('a denied file write still answers 403', async () => {
    const response = await authenticatedTestClient(outsiderToken)
      .patch(`/api/v1/files/${fileId}/metadata`)
      .send({ metadata: { a: 'b' } });

    expect(response.status).toBe(403);
  });

  test('a denied document write still answers 403', async () => {
    const response = await authenticatedTestClient(outsiderToken).delete(
      `/api/v1/documents/${documentId}`
    );

    expect(response.status).toBe(403);
  });
});
