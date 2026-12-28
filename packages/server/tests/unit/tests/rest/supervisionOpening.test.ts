import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import {
  auditOutside,
  conformanceKind,
  restockConfig,
  sendAsHost,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

const set = (key: string, value: string) => {
  return `creator = jsonb_set(creator::jsonb, '{${key}}', '${value}')`;
};

/** Text no database keeps, which only the JSON of its column can spell. */
const LONE = String.raw`creator = replace(creator::text, '"identity":"', '"identity":"\ud800')::json`;

const AT_OPENING = 'diverged at the opening:';
/** The genesis holds, and is of someone else than the row names. */
const OTHER_CREATOR = { at: 0, reason: 'input' };
const NOT_AS_WRITTEN = { at: 1, reason: 'chain' };
const NO_EXPORT = 'cannot audit it: the header of the supervision:';

type Altered = [
  change: string,
  code: number,
  said: string,
  diverged?: { at: number; reason: string },
];

describe('the opening of a supervision, altered behind the application', () => {
  let adminToken: string;
  let projectId: string;
  let subjects = 0;

  const get = (route: string) => {
    return authenticatedTestClient(adminToken).get(`/api/v1${route}`);
  };

  const post = async (route: string, body: object) => {
    const answer = await authenticatedTestClient(adminToken)
      .post(`/api/v1${route}`)
      .send(body);
    expect(answer.status).toBe(201);
    return answer.body;
  };

  /** One record long. */
  const altered = async (statement: string): Promise<string> => {
    subjects += 1;
    const person = {
      type: 'user',
      id: String(decodeJwtClaims(adminToken).publicId),
    };
    const { id } = await post('/supervisions', {
      project_id: projectId,
      kind: { key: 'restock', version: 1 },
      config: restockConfig({ subject: `opening:${subjects}`, person }),
    });
    await sendAsHost({ id });
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(
        `SET LOCAL session_replication_role = replica; ${statement}`,
        { replacements: { id }, transaction }
      );
    });
    return id;
  };

  const exported = async (id: string): Promise<string> => {
    const { status, text } = await get(`/supervisions/${id}/export`);
    expect(status).toBe(200);
    expect(text.trimEnd().split('\n')).toHaveLength(2);
    return text;
  };

  beforeAll(async () => {
    ({ adminToken, projectId } = await setupProjectWithUsers({
      prefix: 'supervisionopening',
      policyActions: [],
    }));
    const content = conformanceKind('restock');
    await post('/supervision-kinds', { project_id: projectId, content });
  }, 60_000);

  test.each([
    [set('identity', '"another"'), 1, `${AT_OPENING} input`, OTHER_CREATOR],
    [
      `creator_commitment = '{"kind":"human","commitment":"sha256s:${'0'.repeat(64)}"}'`,
      1,
      `${AT_OPENING} input`,
      OTHER_CREATOR,
    ],
    [LONE, 1, `${AT_OPENING} record`],
    [`creator_salt = repeat('z', 32)`, 1, `${AT_OPENING} record`],
    [`creator_salt = upper(creator_salt)`, 1, `${AT_OPENING} record`],
    [`creator_salt = 'x'`, 2, NO_EXPORT],
    [`creator = '{"identity":"\\ud800"}'`, 2, NO_EXPORT],
    [`creator = '{}'`, 2, NO_EXPORT],
    [`creator = NULL`, 2, NO_EXPORT],
    [`creator_salt = NULL`, 2, NO_EXPORT],
    [`config_digest = 'another'`, 1, `${AT_OPENING} input`],
    [`config = '{"subject":"\\ud800"}'`, 2, 'cannot audit it: the config:'],
  ] as Altered[])(
    'is exported whole, and refused by each audit: %s',
    async (...row) => {
      const [change, code, said, diverged = NOT_AS_WRITTEN] = row;
      const id = await altered(
        `UPDATE supervisions SET ${change} WHERE public_id = :id`
      );
      expect((await get(`/supervisions/${id}/audit`)).body).toMatchObject({
        verified: false,
        diverged,
      });
      expect(await auditOutside(await exported(id))).toEqual({
        code,
        said: expect.stringContaining(said),
      });
    }
  );

  test('its export says who the row names, as the row does', async () => {
    const id = await altered(
      `UPDATE supervisions SET ${LONE} WHERE public_id = :id`
    );
    const { creator, creatorSalt } = await db.Supervision.findOne({
      where: { publicId: id },
      rejectOnEmpty: true,
    });
    const [header] = (await exported(id)).split('\n');
    expect(JSON.parse(header)).toMatchObject({
      content: { creator },
      salts: { creator: creatorSalt },
    });
  });

  /** Last: it leaves no kind to supervise by. */
  test('a kind that is none is exported whole, and refused too', async () => {
    const id = await altered(
      `UPDATE supervision_kind_versions SET content = '{}' WHERE id =
         (SELECT kind_version_id FROM supervisions WHERE public_id = :id)`
    );
    expect((await get(`/supervisions/${id}/audit`)).body).toMatchObject({
      diverged: { at: 1, reason: 'chain' },
    });
    expect((await auditOutside(await exported(id))).code).toBe(2);
  });
});
