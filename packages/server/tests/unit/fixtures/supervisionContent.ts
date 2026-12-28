import { db } from 'src/db';

import { authenticatedTestClient } from '../testClient';
import { setupProjectWithUsers } from './bootstrap';
import { decodeJwtClaims } from './jwtClaims';
import { conformanceKind, createServiceKey } from './supervisions';

type Method = 'delete' | 'get' | 'patch' | 'post';

/** `body` is the query of a method that takes no body. */
const callAs = (token: string, method: Method, route: string, body: object) => {
  const request = authenticatedTestClient(token)[method](`/api/v1${route}`);
  return method === 'post' || method === 'patch'
    ? request.send(body)
    : request.query(body);
};

type Answer = ReturnType<typeof callAs>;

const refusal = async (answer: Answer) => {
  const { status, body } = await answer;
  return { status, code: body.error?.code };
};

const done = async (answer: Answer) => {
  const { status, body } = await answer;
  expect({ ok: status < 300, error: body.error }).toEqual({ ok: true });
  return body;
};

/** The config of `four-eyes`, with one person in each role of a person. */
const fourEyes = (args: { subject: string; person: string }) => {
  const person = [{ type: 'user', id: args.person }];
  return {
    subject: args.subject,
    n: 1,
    ttl: 3600,
    confirm_within: 3600,
    roles: {
      proposer: person,
      approver: person,
      executor: [{ type: 'service', id: 'merger' }],
      meter: [{ type: 'service', id: 'meter' }],
      provisioner: person,
    },
  };
};

/** A project where an admin plays each person, and a service key measures. */
export const setupSupervisedProject = async (prefix: string) => {
  const setup = await setupProjectWithUsers({ prefix, policyActions: [] });
  const { adminToken, projectId } = setup;
  const person = String(decodeJwtClaims(adminToken).publicId);
  const meter = await createServiceKey({
    adminToken,
    projectId,
    service: 'meter',
  });
  let seq = 0;

  const call = (
    method: Method,
    route: string,
    body: object = {},
    token = adminToken
  ) => {
    return callAs(token, method, route, body);
  };

  const open = (subject: string) => {
    return done(
      call('post', '/supervisions', {
        project_id: projectId,
        kind: { key: 'four-eyes', version: 1 },
        config: fourEyes({ subject, person }),
      })
    );
  };

  const send = (id: string, event: object, expected_generation = 0) => {
    seq += 1;
    return call('post', `/supervisions/${id}/events`, {
      event: { id: `${prefix}-event-${seq}`, ...event },
      expected_generation,
    });
  };

  const propose = (id: string, change = 'one', eventId?: string) => {
    return send(id, {
      type: 'propose',
      input: { change },
      ...(eventId && { id: eventId }),
    });
  };

  /** Two records long. */
  const closed = async (subject: string, change?: string, eventId?: string) => {
    const { id } = await open(subject);
    await done(propose(id, change, eventId));
    await done(send(id, { type: 'close' }, 1));
    return id as string;
  };

  const observation = (subject: string, more: object = {}) => {
    return {
      project_id: projectId,
      subject,
      name: 'change.applied',
      value: null,
      observed_at: new Date().toISOString(),
      ...more,
    };
  };

  const observe = (subject: string, more?: object) => {
    return done(
      call('post', '/observations', observation(subject, more), meter.key)
    );
  };

  await done(
    call('post', '/supervision-kinds', {
      project_id: projectId,
      content: conformanceKind('four-eyes'),
    })
  );

  return {
    ...{ projectId, adminToken, meter },
    ...{ call, refusal, done },
    ...{ open, send, propose, closed, observation, observe },
  };
};

/** Every table with a row that has `text`, in any column. */
export const tablesWith = async (text: string): Promise<string[]> => {
  const [tables] = await db.sequelize.query(
    `SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
      ORDER BY 1`
  );
  const found: string[] = [];
  for (const { name } of tables as { name: string }[]) {
    const [rows] = await db.sequelize.query(
      `SELECT 1 FROM "${name}" it
        WHERE it::text LIKE '%' || :text || '%'
           OR it::text LIKE '%' || encode(:text, 'hex') || '%' LIMIT 1`,
      { replacements: { text } }
    );
    if (rows.length > 0) found.push(name);
  }
  return found;
};
