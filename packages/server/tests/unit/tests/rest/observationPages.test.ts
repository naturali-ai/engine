import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { queriesOf, workOf } from '../../fixtures/queryPlans';
import { authenticatedTestClient } from '../../testClient';

/** Streams of many, of as many later, of few, and too many of one subject. */
const STREAMS = `
  INSERT INTO observation_streams
    (public_id, project_id, subject, name, observer_identity, last_seq)
  SELECT 'obs_str_' || subject || n, projects.id, subject, 'level.' || n % 2,
         'user_' || n / 2, readings
    FROM projects,
         (VALUES ('many', 3, 12000), ('later', 3, 12000), ('few', 3, 40),
                 ('crowd', 70, 3)) AS wanted(subject, streams, readings),
         generate_series(1, streams) AS n
   WHERE projects.public_id = :projectId`;

/** Seven readings of each stream in one instant, the same in all of them. */
const READINGS = `
  INSERT INTO observations (public_id, project_id, stream_id, stream_seq,
    revision, value, value_salt, value_commitment, observed_at, recorded_at,
    observer_type, observer_id, observer_kind, observer_identity,
    observer_salt, observer_commitment, request_digest)
  SELECT 'obs_' || left(md5(public_id || n), 16), project_id, id, n,
         'r' || n % 3, '1', '', '', at, at, 'user', observer_identity, 'human',
         observer_identity, '', '', ''
    FROM observation_streams, generate_series(1, last_seq) AS n,
         LATERAL (SELECT '2026-01-01T00:00:00Z'::timestamptz
                         + (subject = 'later')::int * interval '1 day'
                         + n / 7 * interval '1 s' AS at) AS time`;

const at = (second: number) => {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
};

type Row = {
  id: string;
  subject: string;
  name: string;
  revision: string;
  recorded_at: string;
  observer: string;
};

describe('the pages of observations', () => {
  let token: string;
  let projectId: string;
  /** Every reading, in the order of the list. */
  let all: Row[];

  const page = async (query: object) => {
    const { status, body } = await authenticatedTestClient(token)
      .get('/api/v1/observations')
      .query({ project_id: projectId, ...query });
    expect(status).toBe(200);
    return body as { data: { id: string }[]; next_cursor: string | null };
  };

  const walk = async (query: object) => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const { data, next_cursor } = await page({
        ...query,
        limit: 7,
        ...(cursor && { cursor }),
      });
      for (const { id } of data) ids.push(id);
      cursor = next_cursor;
    } while (cursor);
    return ids;
  };

  const idsWhere = (keeps: (row: Row) => boolean) => {
    return all.filter(keeps).map(({ id }) => {
      return id;
    });
  };

  /** The rows that all the queries of a page went through. */
  const workOfPage = async (query: object) => {
    const queries = await queriesOf(() => {
      return page(query);
    });
    let work = 0;
    for (const sql of queries) {
      if (/FROM \(?.*"observation/.test(sql)) {
        work += await workOf({ query: sql });
      }
    }
    expect(work).toBeGreaterThan(0);
    return work;
  };

  beforeAll(async () => {
    ({ adminToken: token, projectId } = await setupProjectWithUsers({
      prefix: 'observationpages',
      policyActions: [],
    }));
    await db.sequelize.transaction(async (transaction) => {
      const options = { transaction, replacements: { projectId } };
      await db.sequelize.query(
        'SET LOCAL session_replication_role = replica',
        options
      );
      await db.sequelize.query(STREAMS, options);
      await db.sequelize.query(READINGS, options);
    });
    await db.sequelize.query('ANALYZE observations, observation_streams');
    const [rows] = await db.sequelize.query(
      `SELECT one.public_id AS id, subject, name, revision, recorded_at,
              one.observer_identity AS observer
         FROM observations one JOIN observation_streams stream
           ON stream.id = stream_id
        ORDER BY recorded_at DESC, one.public_id DESC`
    );
    all = (rows as (Row & { recorded_at: Date })[]).map((row) => {
      return { ...row, recorded_at: row.recorded_at.toISOString() };
    });
  }, 60_000);

  test('go through several streams that were read in the same instants', async () => {
    const expected = idsWhere(({ subject }) => {
      return subject === 'few';
    });
    expect(expected).toHaveLength(120);
    expect(await walk({ subject: 'few' })).toEqual(expected);
  });

  test('keep to every filter at once with the subject', async () => {
    const filters = {
      name: 'level.1',
      observer: 'user_0',
      revision: 'r1',
      from: at(1),
      to: at(4),
    };
    const expected = idsWhere((row) => {
      return (
        row.subject === 'few' &&
        row.name === filters.name &&
        row.observer === filters.observer &&
        row.revision === filters.revision &&
        row.recorded_at >= filters.from &&
        row.recorded_at <= filters.to
      );
    });
    expect(expected.length).toBeGreaterThan(7);
    expect(await walk({ subject: 'few', ...filters })).toEqual(expected);
  });

  test('go through more streams than are read apart', async () => {
    const expected = idsWhere(({ subject }) => {
      return subject === 'crowd';
    });
    expect(expected).toHaveLength(210);
    expect(await walk({ subject: 'crowd' })).toEqual(expected);
  });

  test('are empty for a subject nobody read', async () => {
    expect(await page({ subject: 'nothing' })).toEqual({
      data: [],
      next_cursor: null,
    });
  });

  test.each([
    ['of a subject', { subject: 'many' }],
    ['of the project', {}],
  ])('read about a page %s, wherever it is', async (_, query) => {
    const { next_cursor } = await page({ ...query, to: at(600) });
    const { k } = JSON.parse(
      Buffer.from(String(next_cursor), 'base64url').toString()
    );
    const { next_cursor: first } = await page(query);
    const { f } = JSON.parse(
      Buffer.from(String(first), 'base64url').toString()
    );
    const deep = Buffer.from(JSON.stringify({ k, f })).toString('base64url');
    expect(await workOfPage(query)).toBeLessThan(3000);
    expect(await workOfPage({ ...query, cursor: deep })).toBeLessThan(3000);
  });
});
