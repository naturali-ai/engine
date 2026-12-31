import crypto from 'node:crypto';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient } from '../../testClient';

const AUDIENCE = 'https://api.example.com';

/**
 * A fork opens as `POST /sessions` opens a session (`openSession`): for the
 * actor the request serves, and in the group the source acts in.
 */
describe('A fork of a session of an actor', () => {
  let turn: AgentToolTurn;
  let actorPolicy: string;
  let sessionsOnly: string;
  let documentId: string;
  let agentId: string;
  let singleAgentId: string;
  let toolName: string;
  const savedAudience = process.env.ACTOR_TOKEN_AUDIENCE;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  type Client = ReturnType<typeof authenticatedTestClient>;

  const created = async (path: string, body: object): Promise<string> => {
    const res = await turn.api().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createActor = () => {
    return created('actors', { project_id: turn.projectId, name: 'person' });
  };

  const createGroup = async (actor: string) => {
    const group = await created('actor-groups', {
      project_id: turn.projectId,
      name: turn.unique('group'),
      policy_ids: [sessionsOnly],
    });
    const res = await turn
      .api()
      .put(`/api/v1/actor-groups/${group}/members/${actor}`)
      .send({ role: 'member' });
    expect(res.status).toBe(200);
    return group;
  };

  const asActor = async (args: { actor: string; group?: string }) => {
    const res = await turn
      .api()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: args.actor,
        audience: AUDIENCE,
        policy_ids: [actorPolicy],
        ...(args.group ? { actor_group_id: args.group } : {}),
      });
    expect(res.status).toBe(201);
    return authenticatedTestClient(res.body.access_token);
  };

  const sessionOf = (args: {
    actor?: string;
    group?: string;
    agent?: string;
  }) => {
    return created('sessions', {
      agent_id: args.agent ?? agentId,
      ...(args.actor ? { actor_id: args.actor } : {}),
      ...(args.group ? { actor_group_id: args.group } : {}),
    });
  };

  const fork = (session: string, client: Client = turn.api(), body = {}) => {
    return client.post(`/api/v1/sessions/${session}/fork`).send(body);
  };

  /** Whether a turn of the session reads a document the group may not. */
  const readsDocument = async (session: string, client: Client) => {
    const message = await client
      .post(`/api/v1/sessions/${session}/messages`)
      .send({
        message: proposeCalls([
          { name: toolName, args: { document_id: documentId } },
        ]).content,
      });
    expect(message.status).toBe(201);
    const res = await client.post(
      `/api/v1/sessions/${session}/generate?wait=true`
    );
    expect(res.status).toBe(200);
    return JSON.parse(res.body.content)[0];
  };

  beforeAll(async () => {
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    turn = await startAgentToolTurn({ prefix: 'forkgroup' });
    const allow = (action: string[]) => {
      return turn.createPolicy({ statement: [{ effect: 'Allow', action }] });
    };
    actorPolicy = await allow([
      'agents:*',
      'documents:GetDocument',
      'documents:ListDocuments',
      'tools:CallTool',
      'actors:GetActor',
    ]);
    // Listing shows the document, so the group's refused read of it is stated.
    sessionsOnly = await allow([
      'agents:*',
      'tools:CallTool',
      'documents:ListDocuments',
    ]);
    documentId = await created('documents', {
      project_id: turn.projectId,
      content: 'the group may not read this',
    });
    const tool = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: ['get-document'],
    });
    toolName = `${tool.name}_get-document`;
    const bindings = { tool_bindings: [{ tool_id: tool.id }] };
    agentId = await turn.createAgent(bindings);
    singleAgentId = await turn.createAgent({
      ...bindings,
      single_session_per_actor: true,
    });
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    if (savedAudience === undefined) delete process.env.ACTOR_TOKEN_AUDIENCE;
    else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
    await turn.close();
  });

  test("made by the project stays the member's, in the group", async () => {
    const actor = await createActor();
    const group = await createGroup(actor);
    const source = await sessionOf({ actor, group });

    const res = await fork(source);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      actor_id: actor,
      actor_group_id: group,
      forked_from_session_id: source,
    });
    const refused = await readsDocument(res.body.id, turn.api());
    expect(JSON.stringify(refused)).toContain(group);
    expect(JSON.stringify(refused)).not.toContain('may not read this');

    const again = await fork(res.body.id);
    expect(again.body).toMatchObject({
      actor_id: actor,
      actor_group_id: group,
    });
  });

  test('made by the project of a session in no group has no actor', async () => {
    const source = await sessionOf({ actor: await createActor() });
    const res = await fork(source);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ actor_id: null, actor_group_id: null });
  });

  test('made for the actor is its own, in the group of the source', async () => {
    const actor = await createActor();
    const group = await createGroup(actor);
    for (const [source, client, expected] of [
      [await sessionOf({ actor }), await asActor({ actor }), null],
      [await sessionOf({ actor, group }), await asActor({ actor }), group],
      [await sessionOf({ actor }), await asActor({ actor, group }), group],
      [
        await sessionOf({ actor, group }),
        await asActor({ actor, group }),
        group,
      ],
    ] as const) {
      const res = await fork(source, client);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        actor_id: actor,
        actor_group_id: expected,
      });
      const read = await client.get(`/api/v1/sessions/${res.body.id}`);
      expect(read.status).toBe(200);
    }
  });

  test("is listed to the actor only when it is the actor's", async () => {
    const actor = await createActor();
    const source = await sessionOf({ actor });
    const client = await asActor({ actor });
    const own = await fork(source, client);
    const byProject = await fork(source);
    const listed = async (as: Client) => {
      const res = await as.get(`/api/v1/sessions/${source}/forks`);
      expect(res.status).toBe(200);
      return res.body.data
        .map((session: { id: string }) => {
          return session.id;
        })
        .sort();
    };
    expect(await listed(client)).toEqual([own.body.id]);
    expect(await listed(turn.api())).toEqual(
      [own.body.id, byProject.body.id].sort()
    );
  });

  test('is refused to a request in another group than the source', async () => {
    const actor = await createActor();
    const source = await sessionOf({ actor, group: await createGroup(actor) });
    const other = await asActor({ actor, group: await createGroup(actor) });
    const res = await fork(source, other);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('ACTOR_GROUP_MISMATCH');
  });

  test('is refused once the actor has left the group', async () => {
    const actor = await createActor();
    const group = await createGroup(actor);
    const source = await sessionOf({ actor, group });
    const left = await turn
      .api()
      .delete(`/api/v1/actor-groups/${group}/members/${actor}`);
    expect(left.status).toBe(204);
    const res = await fork(source);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACTOR_GROUP_MEMBERSHIP_REQUIRED');
    const forks = await turn.api().get(`/api/v1/sessions/${source}/forks`);
    expect(forks.body.data).toEqual([]);
  });

  test("is held to the agent's one open session of the actor", async () => {
    const actor = await createActor();
    const source = await sessionOf({ actor, agent: singleAgentId });
    const client = await asActor({ actor });
    const res = await fork(source, client);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SINGLE_SESSION_CONFLICT');

    const elsewhere = await fork(source, client, { target_agent_id: agentId });
    expect(elsewhere.status).toBe(201);
    const byProject = await fork(source);
    expect(byProject.status).toBe(201);
  });
});
