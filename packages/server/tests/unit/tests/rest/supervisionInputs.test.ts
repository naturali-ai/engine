import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { conformanceKind, createServiceKey } from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

const SUBJECT = 'repo:main';
const BASE = 'r1';

type Input = {
  name: string;
  status: string;
  candidates: { observation_id: string }[];
};

test('an input that asks for a revision reads the last reading of it', async () => {
  const { adminToken, projectId } = await setupProjectWithUsers({
    prefix: 'supervisioninputs',
    policyActions: [],
  });
  const post = async (path: string, body: object, token = adminToken) => {
    const { status, body: answer } = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    expect({ path, status, error: answer.error }).toEqual({
      path,
      status: expect.any(Number),
    });
    return answer;
  };
  const { key } = await createServiceKey({
    adminToken,
    projectId,
    service: 'ci',
  });
  const admin = [
    { type: 'user', id: String(decodeJwtClaims(adminToken).publicId) },
  ];
  const content = conformanceKind('change-gate');
  await post('/supervision-kinds', { project_id: projectId, content });
  const { id } = await post('/supervisions', {
    project_id: projectId,
    kind: { key: 'change-gate', version: 1 },
    config: {
      subject: SUBJECT,
      base: BASE,
      required: [],
      protected: [],
      floor: 0,
      limit: 3,
      evidence_within: 600,
      merge_within: 600,
      roles: {
        author: [{ type: 'service', id: 'author' }],
        owner: admin,
        meter: [{ type: 'service', id: 'ci' }],
        merger: [{ type: 'service', id: 'merger' }],
        provisioner: admin,
      },
    },
  });
  const report = async (changes: object): Promise<string> => {
    const reading = {
      project_id: projectId,
      subject: SUBJECT,
      name: 'ci.report',
      observed_at: new Date().toISOString(),
      ...changes,
    };
    return (await post('/observations', reading, key)).id;
  };
  const readOfBase = async () => {
    const event = {
      type: 'break_glass',
      input: { revision: 'r2', note: 'now' },
    };
    const { inputs } = await post(`/supervisions/${id}/preview`, { event });
    const base = (inputs as Input[]).find(({ name }) => {
      return name === 'base';
    });
    const ids = base?.candidates.map(({ observation_id }) => {
      return observation_id;
    });
    return [base?.status, ids];
  };

  await report({ revision: BASE, value: 1 });
  const last = await report({ revision: BASE, value: 2 });
  expect(await readOfBase()).toEqual(['ok', [last]]);
  const other = await report({ revision: 'r2', value: 3 });
  expect(await readOfBase()).toEqual(['ok', [last]]);

  await report({ withdraws: other });
  await report({ withdraws: last });
  expect(await readOfBase()).toEqual(['missing', [last]]);
});
