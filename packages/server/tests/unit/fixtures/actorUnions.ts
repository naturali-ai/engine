import crypto from 'node:crypto';

import { db } from 'src/db';
import { ACTOR_REFERENCES } from 'src/lib/actorReferences';
import { uniteActors } from 'src/lib/actorUnion';
import { actorUnions } from 'src/lib/actorUnionQueue';
import type { Transaction } from 'src/lib/dbTransaction';
import { drainQueue } from 'src/lib/queue';

import { testClient } from '../testClient';
import { startAgentToolTurn } from './agentToolTurn';
import { testGrant } from './bootstrap';
import { startFakeOauthProvider } from './fakeOauthProvider';
import { createPlaybookCase } from './playbookCase';

/** What one person's actors hold, and the queue that ends a union of two. */

const AUDIENCE = 'https://api.example.com';

const collect = (id: string, field: string) => {
  return {
    id,
    title: id,
    kind: 'collect',
    final: true,
    inputs: [
      {
        name: field,
        schema: { type: 'string' },
        required: true,
        source: 'manual',
      },
    ],
  };
};

const reading = (companyId: string) => {
  return {
    upstreams: [{ name: 'company', playbook_id: companyId }],
    nodes: [
      {
        id: 'company',
        title: 'Company',
        kind: 'upstream',
        final: true,
        upstream: { name: 'company', node_id: 'profile' },
        inputs: [],
      },
    ],
  };
};

const rowId = async (publicId: string): Promise<number> => {
  const actor = await db.Actor.findOne({
    where: { publicId },
    attributes: ['id'],
    rejectOnEmpty: true,
  });
  return actor.id as number;
};

/** How many rows name the actor, by each column of `ACTOR_REFERENCES`. */
export const holdingsOf = async (
  publicId: string
): Promise<Record<string, number>> => {
  const actorDbId = await rowId(publicId);
  const held: Record<string, number> = {};
  for (const reference of Object.keys(ACTOR_REFERENCES)) {
    const [model, column] = reference.split('.');
    const { type } = db.sequelize.model(model).rawAttributes[column];
    const named = String(type).startsWith('INTEGER') ? actorDbId : publicId;
    const rows = await db.sequelize
      .model(model)
      .count({ where: { [column]: named } });
    if (rows > 0) held[reference] = rows;
  }
  return held;
};

const unionItems = () => {
  return db.QueueItem.findAll({ where: { queue: actorUnions.name } });
};

/** Runs what a union left to do once, while work of before it may still run. */
export const runUnions = async (): Promise<number> => {
  await db.QueueItem.update(
    { availableAt: new Date(0) },
    { where: { queue: actorUnions.name } }
  );
  await drainQueue({ queue: actorUnions });
  return (await unionItems()).length;
};

/** Dates back when the union was last seen, past what a request may take. */
export const ageUnions = async (): Promise<void> => {
  for (const item of await unionItems()) {
    await item.update({
      payload: {
        ...item.payload,
        since: new Date(Date.now() - 60 * 60_000).toISOString(),
      },
    });
  }
};

/** Runs it as after every request of before the union ended. */
export const settleUnions = async (): Promise<number> => {
  await runUnions();
  await ageUnions();
  return runUnions();
};

type Turn = Awaited<ReturnType<typeof startAgentToolTurn>>;

const creatorOf = (turn: Turn) => {
  return async (path: string, body: Record<string, unknown>) => {
    const res = await turn.api().post(path).send(body);
    if (res.status >= 300) {
      throw new Error(`${path} ${res.status} ${JSON.stringify(res.body)}`);
    }
    return res.body as { id: string } & Record<string, unknown>;
  };
};

type Create = ReturnType<typeof creatorOf>;

const caseBuilders = (args: { turn: Turn; created: Create }) => {
  const { created, turn } = args;

  const playbook = async (definition: object): Promise<string> => {
    const { id } = await created('/api/v1/playbooks', {
      policy_ids: await testGrant({ token: turn.adminToken }),
      project_id: turn.projectId,
      name: turn.unique('playbook'),
      definition,
    });
    return id;
  };

  const openCase = async (body: {
    playbookId: string;
    actorId: string;
    /** `null` leaves out what a playbook kept per actor derives. */
    subject?: string | null;
    reuse?: boolean;
  }): Promise<string> => {
    const res = await createPlaybookCase({
      client: turn.api(),
      playbookId: body.playbookId,
      body: {
        actor_id: body.actorId,
        ...(body.subject === null ? {} : { subject: body.subject ?? 'june' }),
        ...(body.reuse && { reuse_existing: true }),
      },
    });
    if (res.status >= 300) throw new Error(JSON.stringify(res.body));
    return res.body.id;
  };

  return { playbook, openCase };
};

/** A provider an actor connects an account of. */
export const oauthBuilders = async (args: {
  turn: Pick<Turn, 'projectId' | 'unique'>;
  created: Create;
}) => {
  const { created, turn } = args;
  const { projectId, unique } = turn;
  const oauth = await startFakeOauthProvider();
  const secret = await created('/api/v1/secrets', {
    project_id: projectId,
    name: unique('secret'),
    value: 'shh',
  });

  const oauthClient = async (): Promise<string> => {
    const { id } = await created('/api/v1/oauth-clients', {
      project_id: projectId,
      name: unique('client'),
      authorize_url: `${oauth.url}/authorize`,
      token_url: `${oauth.url}/token`,
      revocation_url: `${oauth.url}/revoke`,
      client_id: 'fake-client',
      client_secret: `{{secret:${secret.id}}}`,
      scopes: ['tweet.read', 'offline.access'],
      redirect_uri: 'https://app.example.com/oauth/callback',
    });
    return id;
  };

  const connect = async (body: { actorId: string; clientId: string }) => {
    const started = await created('/api/v1/oauth-connections', {
      oauth_client_id: body.clientId,
      actor_id: body.actorId,
    });
    const state = new URL(String(started.authorize_url)).searchParams.get(
      'state'
    ) as string;
    const done = await testClient
      .get('/api/v1/oauth-connections/callback')
      .query({ code: 'good-code', state });
    if (done.status !== 200) throw new Error(JSON.stringify(done.body));
    return done.body.id as string;
  };

  return { oauth, oauthClient, connect };
};

const personBuilders = async (args: { turn: Turn; created: Create }) => {
  const { created, turn } = args;
  const { projectId, unique } = turn;
  const store = await created('/api/v1/memory-stores', {
    project_id: projectId,
    name: unique('store'),
  });

  const actor = async (body: Record<string, unknown> = {}): Promise<string> => {
    const { id } = await created('/api/v1/actors', {
      project_id: projectId,
      name: unique('person'),
      ...body,
    });
    return id;
  };

  const memory = async (actorId: string): Promise<string> => {
    const { id } = await created('/api/v1/memories', {
      memory_store_id: store.id,
      content: unique('fact'),
      actor_id: actorId,
    });
    return id;
  };

  const agentId = await turn.createAgent({});

  /** A session of the actor's, with a message of its own. */
  const session = async (
    actorId: string,
    message: string = unique('hi'),
    servedBy: string = agentId
  ): Promise<string> => {
    const { id } = await created('/api/v1/sessions', {
      agent_id: servedBy,
      actor_id: actorId,
    });
    await created(`/api/v1/sessions/${id}/messages`, { message });
    return id;
  };

  const token = (actorId: string, policyIds: string[]) => {
    return created('/api/v1/actor-tokens', {
      actor_id: actorId,
      audience: AUDIENCE,
      policy_ids: policyIds,
    });
  };

  return { actor, memory, session, storeId: store.id, token };
};

/** A project with one of each thing an actor may hold, and the builders. */
export const startUnionProject = async (args: { prefix: string }) => {
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;
  const savedAudience = process.env.ACTOR_TOKEN_AUDIENCE;
  process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
  process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const turn = await startAgentToolTurn({ prefix: args.prefix });
  const created = creatorOf(turn);
  const cases = caseBuilders({ turn, created });
  const connections = await oauthBuilders({ turn, created });
  const company = await cases.playbook({ nodes: [collect('profile', 'cnpj')] });
  return {
    ...turn,
    ...cases,
    ...connections,
    ...(await personBuilders({ turn, created })),
    created,
    playbooks: {
      company,
      reading: await cases.playbook(reading(company)),
      perActor: await cases.playbook({
        subject: { per: 'actor' },
        nodes: [collect('profile', 'cnpj')],
      }),
      keyed: await cases.playbook({ nodes: [collect('month', 'revenue')] }),
    },
    close: async () => {
      if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
      else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
      if (savedAudience === undefined) delete process.env.ACTOR_TOKEN_AUDIENCE;
      else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
      await connections.oauth.close();
      await turn.close();
    },
  };
};

export type UnionProject = Awaited<ReturnType<typeof startUnionProject>>;

/** An actor holding one thing of each kind a crash may leave half moved. */
export const ownOfEach = async (args: {
  project: UnionProject;
  clientId: string;
}) => {
  const { clientId, project } = args;
  const actorId = await project.actor({
    external_id: crypto.randomUUID(),
  });
  const { keyed, perActor } = project.playbooks;
  return {
    actorId,
    cases: [
      await project.openCase({ playbookId: keyed, actorId }),
      await project.openCase({ playbookId: perActor, actorId, subject: null }),
    ],
    memoryId: await project.memory(actorId),
    sessionId: await project.session(actorId),
    connectionId: await project.connect({ actorId, clientId }),
  };
};

/** A caller that only joins: `uniteActors` in a transaction of its own. */
export const joinActors = (
  args: Omit<Parameters<typeof uniteActors>[0], 'transaction'>
) => {
  return db.sequelize.transaction((transaction: Transaction) => {
    return uniteActors({ ...args, transaction });
  });
};
