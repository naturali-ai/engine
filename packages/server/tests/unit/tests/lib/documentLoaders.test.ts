import { db } from 'src/db';
import {
  fetchDocumentByIdWithContext,
  fetchDocumentWithContext,
} from 'src/lib/documentLoaders';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * A loaded document is built from one plain row; it must be the instance a
 * hydrating `findOne` with the same include gives, so a column added to a
 * model, or a default scope changed, reaches every reader the same way.
 */
describe('documentLoaders', () => {
  let documentId: string;
  let projectId: number;

  const hydrated = (where: { publicId: string } | { id: number }) => {
    return db.Document.findOne({
      where,
      include: [
        {
          model: db.File,
          as: 'file',
          include: [{ model: db.Project, as: 'project' }],
        },
      ],
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'docloaders',
      policyActions: ['documents:*'],
      createNoPermUser: false,
    });
    const created = await authenticatedTestClient(setup.userToken)
      .post('/api/v1/documents')
      .send({
        project_id: setup.projectId,
        content: 'Loaded.',
        filename: 'loaded.txt',
        title: 'Loaded',
        tags: { team: 'a' },
        metadata: { pages: 2 },
      });
    expect(created.status).toBe(201);
    documentId = created.body.id;
    const doc = await db.Document.findOne({
      where: { publicId: documentId },
      include: [{ model: db.File, as: 'file' }],
    });
    projectId = doc!.file.projectId as number;
  });

  test('by public id, the instance a hydrating findOne gives', async () => {
    const loaded = await fetchDocumentWithContext(documentId);
    const expected = await hydrated({ publicId: documentId });
    expect(loaded!.toJSON()).toEqual(expected!.toJSON());
    expect(loaded!.isNewRecord).toBe(false);
    expect(loaded!.changed()).toBe(false);
  });

  test('by id, the instance a hydrating findOne gives', async () => {
    const expected = await hydrated({ publicId: documentId });
    const loaded = await fetchDocumentByIdWithContext(expected!.id as number);
    expect(loaded!.toJSON()).toEqual(expected!.toJSON());
  });

  test('the default scope still leaves out convertedPages', async () => {
    const loaded = await fetchDocumentWithContext(documentId);
    expect(loaded!.toJSON()).not.toHaveProperty('convertedPages');
  });

  test('a project scope finds the document only in its project', async () => {
    expect(await fetchDocumentWithContext(documentId, [projectId])).not.toBe(
      null
    );
    expect(await fetchDocumentWithContext(documentId, [])).toBe(null);
    expect(await fetchDocumentWithContext(documentId, [projectId + 1e6])).toBe(
      null
    );
    expect(await fetchDocumentWithContext('doc_missing')).toBe(null);
  });

  test('an update through the built instance is saved', async () => {
    const loaded = await fetchDocumentWithContext(documentId);
    await loaded!.update({ title: 'Renamed' });
    const reread = await hydrated({ publicId: documentId });
    expect(reread!.title).toBe('Renamed');
  });
});
