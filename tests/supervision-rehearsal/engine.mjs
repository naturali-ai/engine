import { setTimeout as sleep } from 'node:timers/promises';

import { NaturaliEngineClient } from '../../packages/sdk/dist/index.mjs';

const baseUrl = process.env.SERVER_URL ?? 'http://localhost:50477';

const clientOf = (token) => {
  return new NaturaliEngineClient({ baseUrl, token });
};

/** The data of an answer, or a throw that holds the error. */
export const done = async (answer) => {
  const { data, error } = await answer;
  if (error) throw new Error(JSON.stringify(error));
  return data;
};

/** Reads until there is something. */
export const until = async ({ what, read }) => {
  const end = Date.now() + 30_000;
  for (;;) {
    const found = await read();
    if (found) return found;
    if (Date.now() > end) throw new Error(`never came: ${what}`);
    await sleep(100);
  }
};

const GRANTS = ['supervisions:*', 'observations:*', 'api-keys:*'];

const login = async (body) => {
  return (await done(clientOf().users.loginUser({ body }))).token;
};

/** A project of its own, and who takes part in it, each with a credential. */
export const enter = async () => {
  const run = `rehearsal${Date.now()}`;
  const admin = clientOf(
    await login({ username: 'admin', password: 'Admin1234!' })
  );
  const { id: project_id } = await done(
    admin.projects.createProject({ body: { name: run } })
  );
  const document = { statement: [{ effect: 'Allow', action: GRANTS }] };
  const policy = await done(
    admin.policies.createPolicy({ body: { document } })
  );

  const person = async (name) => {
    const body = { username: `${run}${name}`, password: 'Rehearsal1234!' };
    const { id } = await done(admin.users.createUser({ body }));
    await done(
      admin.users.attachUserPolicies({
        path: { user_id: id },
        body: { policy_ids: [policy.id] },
      })
    );
    const client = clientOf(await login(body));
    return { client, principal: { type: 'user', id } };
  };
  /** A key an admin says is held by a service. */
  const service = async (name) => {
    const body = { name, project_id, service: name };
    const { key } = await done(admin.apiKeys.createApiKey({ body }));
    return { client: clientOf(key), principal: { type: 'service', id: name } };
  };
  /** A key a person gives to a program. */
  const agentOf = async ({ client }) => {
    const body = { name: 'agent', project_id };
    const { id, key } = await done(client.apiKeys.createApiKey({ body }));
    return { client: clientOf(key), principal: { type: 'api_key', id } };
  };

  const names = ['ci', 'git', 'integrator', 'meter', 'executor'];
  const [ci, git, integrator, meter, executor] = await Promise.all(
    names.map(service)
  );
  const owner = await person('owner');
  const agent = await agentOf(await person('author'));
  return { project_id, owner, agent, ci, git, integrator, meter, executor };
};

let sent = 0;

/** A supervision, as those who take part in it see it. */
export const supervise = async ({ cast, kind, config }) => {
  const { project_id, owner } = cast;
  const { subject } = config;
  const { id } = await done(
    owner.client.supervisions.createSupervision({
      body: { project_id, kind, config },
    })
  );
  const path = { supervision_id: id };

  const read = ({ client } = owner) => {
    return done(client.supervisions.getSupervision({ path }));
  };
  const records = async () => {
    const query = { limit: 100 };
    const answer = owner.client.supervisions.listSupervisionRecords({
      path,
      query,
    });
    return (await done(answer)).data.map(({ record }) => {
      return record;
    });
  };
  const reasons = async () => {
    return (await records()).map(({ decision }) => {
      return decision.reason;
    });
  };

  return {
    id,
    read,
    records,
    reasons,
    /** What the supervision asks of its executor, once it asks. */
    pending: (executor) => {
      return until({
        what: 'an action to do',
        read: async () => {
          return (await read(executor)).pending_action;
        },
      });
    },
    decides: (reason) => {
      return until({
        what: reason,
        read: async () => {
          return (await reasons()).includes(reason);
        },
      });
    },
    calls: () => {
      return until({
        what: 'a call for a person',
        read: async () => {
          return (await read()).needs_person;
        },
      });
    },
    observe: async ({ by, ...observation }) => {
      const observed_at = new Date().toISOString();
      const body = { project_id, subject, observed_at, ...observation };
      return done(by.client.observations.createObservation({ body }));
    },
    /** Sends an event, again while another is decided first. */
    send: ({ by, type, input }) => {
      const send = async () => {
        const { generation: expected_generation } = await read();
        sent += 1;
        const event = { id: `rehearsal-${sent}`, type, input };
        const body = { event, expected_generation };
        const { data, error } =
          await by.client.supervisions.submitSupervisionEvent({ path, body });
        const code = data ? null : error.error.code;
        if (['SUPERVISION_STALE', 'SUPERVISION_BUSY'].includes(code)) return;
        return { code, reason: data?.record.record.decision.reason };
      };
      return until({ what: `an answer to ${type}`, read: send });
    },
    exported: () => {
      const query = {};
      return done(
        owner.client.supervisions.exportSupervision({
          path,
          query,
          parseAs: 'text',
        })
      );
    },
  };
};
