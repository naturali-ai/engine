import crypto from 'node:crypto';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient } from '../../testClient';

/**
 * The group a call acts in comes from its actor token or its session. The
 * group's policies then cap every check the call makes, read live, and the
 * call is refused once its actor is not a member.
 */

const AUDIENCE = 'https://api.example.com';

describe('The actor group a call acts in', () => {
  let turn: AgentToolTurn;
  let actorPolicy: string;
  let sessionsOnly: string;
  let documentId: string;
  let agentAsCaller: string;
  let agentAsAgent: string;
  let toolName: string;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;
  const savedAudience = process.env.ACTOR_TOKEN_AUDIENCE;

  const created = async (path: string, body: object): Promise<string> => {
    const res = await turn.api().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createActor = () => {
    return created('actors', { project_id: turn.projectId, name: 'person' });
  };

  const createGroup = async (args: { members: string[]; policy?: string }) => {
    const group = await created('actor-groups', {
      project_id: turn.projectId,
      name: turn.unique('group'),
      policy_ids: args.policy ? [args.policy] : [],
    });
    for (const actor of args.members) {
      const res = await turn
        .api()
        .put(`/api/v1/actor-groups/${group}/members/${actor}`)
        .send({ role: 'member' });
      expect(res.status).toBe(200);
    }
    return group;
  };

  const removeMember = async (args: { group: string; actor: string }) => {
    const res = await turn
      .api()
      .delete(`/api/v1/actor-groups/${args.group}/members/${args.actor}`);
    expect(res.status).toBe(204);
  };

  const mint = (args: { actor: string; group?: string }) => {
    return turn
      .api()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: args.actor,
        audience: AUDIENCE,
        policy_ids: [actorPolicy],
        ...(args.group ? { actor_group_id: args.group } : {}),
      });
  };

  const asActor = async (args: { actor: string; group?: string }) => {
    const res = await mint(args);
    expect(res.status).toBe(201);
    return authenticatedTestClient(res.body.access_token);
  };

  const openSession = (args: {
    agent?: string;
    actor?: string;
    group?: string;
  }) => {
    return turn
      .api()
      .post('/api/v1/sessions')
      .send({
        agent_id: args.agent ?? agentAsCaller,
        ...(args.actor ? { actor_id: args.actor } : {}),
        ...(args.group ? { actor_group_id: args.group } : {}),
      });
  };

  /** A session turn whose model reads `documentId` through a builtin tool. */
  const readInSession = async (args: {
    session: string;
    client?: ReturnType<typeof authenticatedTestClient>;
    author?: string;
  }) => {
    const client = args.client ?? turn.api();
    const message = await client
      .post(`/api/v1/sessions/${args.session}/messages`)
      .send({
        message: proposeCalls([
          { name: toolName, args: { document_id: documentId } },
        ]).content,
        ...(args.author ? { actor_id: args.author } : {}),
      });
    if (message.status !== 201) return message;
    return client.post(`/api/v1/sessions/${args.session}/generate?wait=true`);
  };

  const resultOf = (res: { body: { content?: string } }) => {
    return JSON.parse(res.body.content ?? '[]')[0];
  };

  beforeAll(async () => {
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    turn = await startAgentToolTurn({ prefix: 'actorgroupctx' });
    actorPolicy = await turn.createPolicy({
      statement: [
        {
          effect: 'Allow',
          action: [
            'agents:*',
            'documents:GetDocument',
            'documents:ListDocuments',
            'tools:CallTool',
            'actors:GetActor',
          ],
        },
      ],
    });
    // Listing shows the document, so the group's refused read of it is stated.
    sessionsOnly = await turn.createPolicy({
      statement: [
        {
          effect: 'Allow',
          action: ['agents:*', 'tools:CallTool', 'documents:ListDocuments'],
        },
      ],
    });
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
    agentAsCaller = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });
    agentAsAgent = await turn.createAgent({
      run_as: 'agent',
      policy_ids: [actorPolicy],
      tool_bindings: [{ tool_id: tool.id }],
    });
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    if (savedAudience === undefined) delete process.env.ACTOR_TOKEN_AUDIENCE;
    else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
    await turn.close();
  });

  describe('an actor token', () => {
    test("is held to the group's policies, and one naming no group is not", async () => {
      const actor = await createActor();
      const group = await createGroup({
        members: [actor],
        policy: sessionsOnly,
      });
      const read = `/api/v1/documents/${documentId}`;

      const minted = await mint({ actor, group });
      expect(minted.body.actor_group_id).toBe(group);
      const capped = await authenticatedTestClient(
        minted.body.access_token
      ).get(read);
      expect(capped.status).toBe(403);
      expect(capped.body.error.meta.denied_by).toEqual({
        type: 'actor_group',
        id: group,
      });

      const free = await (await asActor({ actor })).get(read);
      expect(free.status).toBe(200);
    });

    test("refused by its group's policies, points at the group's policy_ids", async () => {
      const actor = await createActor();
      const group = await createGroup({
        members: [actor],
        policy: sessionsOnly,
      });

      const res = await (
        await asActor({ actor, group })
      ).get(`/api/v1/documents/${documentId}`);

      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: 'FORBIDDEN',
        message: `Forbidden: actor group ${group}'s policies deny documents:GetDocument on srn:project/${turn.projectId}/document/${documentId}`,
        hint: expect.stringContaining("actor group's `policy_ids`"),
        meta: { denied_by: { type: 'actor_group', id: group } },
      });
      expect(res.body.error.hint).not.toContain('actor token');
    });

    test('refused once its actor is not a member, names the membership', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [actor] });
      const inGroup = await asActor({ actor, group });
      const list = `/api/v1/sessions?project_id=${turn.projectId}`;
      expect((await inGroup.get(list)).status).toBe(200);

      await removeMember({ group, actor });

      const res = await inGroup.get(list);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: 'FORBIDDEN',
        message: `Forbidden: actor ${actor} is not a member of actor group ${group}, so the group denies agents:ListSessions on srn:project/${turn.projectId}/agent/*/session`,
        hint: expect.stringContaining('not a member'),
        meta: {
          action: 'agents:ListSessions',
          denied_by: { type: 'actor_group', id: group, non_member: actor },
        },
      });
    });

    test('names only a group its actor is a member of', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [] });

      for (const named of [group, 'agrp_unknown']) {
        const res = await mint({ actor, group: named });
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('ACTOR_GROUP_MEMBERSHIP_REQUIRED');
      }
    });

    test('allows nothing once its actor is removed or its group deleted', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [actor] });
      const deleted = await createGroup({ members: [actor] });
      const inGroup = await asActor({ actor, group });
      const inDeleted = await asActor({ actor, group: deleted });
      const free = await asActor({ actor });
      const read = `/api/v1/documents/${documentId}`;
      expect((await inGroup.get(read)).status).toBe(200);
      expect((await inDeleted.get(read)).status).toBe(200);

      await removeMember({ group, actor });
      await turn.api().delete(`/api/v1/actor-groups/${deleted}`);

      // A credential allowed nothing in the project is not told what is there.
      expect((await inGroup.get(read)).status).toBe(404);
      expect((await inDeleted.get(read)).status).toBe(404);
      expect((await free.get(read)).status).toBe(200);
    });

    test('keeps its group across a refresh', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [actor] });
      const minted = await mint({ actor, group });

      const refreshed = await turn
        .api()
        .post('/api/v1/actor-tokens/refresh')
        .send({ refresh_token: minted.body.refresh_token });

      expect(refreshed.body.actor_group_id).toBe(group);
    });
  });

  describe('a session', () => {
    test('names the group it acts in, and lists by it', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [actor] });

      const opened = await openSession({ actor, group });
      expect(opened.status).toBe(201);
      expect(opened.body.actor_group_id).toBe(group);
      const plain = await openSession({ actor });
      expect(plain.body.actor_group_id).toBeNull();

      const list = await turn
        .api()
        .get(`/api/v1/sessions?actor_group_id=${group}`);
      expect(
        list.body.data.map((session: { id: string }) => {
          return session.id;
        })
      ).toEqual([opened.body.id]);
    });

    test('a formation declares acts in its group, which no deploy changes', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [actor] });
      const other = await createGroup({ members: [actor] });
      const templateIn = (actorGroup: string) => {
        return {
          resources: {
            chat: {
              type: 'session',
              properties: {
                agent_id: agentAsCaller,
                actor_id: actor,
                actor_group_id: actorGroup,
              },
            },
          },
        };
      };
      const deployed = await turn
        .api()
        .post('/api/v1/formations')
        .send({
          project_id: turn.projectId,
          name: turn.unique('grouped'),
          template: templateIn(group),
        });
      expect(deployed.body.status).toBe('active');
      const session = deployed.body.resources[0].physical_resource_id;
      const read = () => {
        return turn.api().get(`/api/v1/sessions/${session}`);
      };
      expect((await read()).body.actor_group_id).toBe(group);

      const changed = await turn
        .api()
        .put(`/api/v1/formations/${deployed.body.id}`)
        .send({ template: templateIn(other) });
      expect(JSON.stringify(changed.body.error)).toContain(
        'actor_group_id is immutable'
      );
      expect((await read()).body.actor_group_id).toBe(group);
    });

    test('is refused in a group its actor is not in, or with no actor', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [] });

      const outside = await openSession({ actor, group });
      expect(outside.status).toBe(403);
      expect(outside.body.error.code).toBe('ACTOR_GROUP_MEMBERSHIP_REQUIRED');

      const nobody = await openSession({ group });
      expect(nobody.status).toBe(400);
      expect(nobody.body.error.code).toBe('VALIDATION_FAILED');
    });

    test("opened by a token takes the token's group and no other", async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [actor] });
      const other = await createGroup({ members: [actor] });
      const client = await asActor({ actor, group });
      const open = (body: object) => {
        return client
          .post('/api/v1/sessions')
          .send({ agent_id: agentAsCaller, actor_id: actor, ...body });
      };

      expect((await open({})).body.actor_group_id).toBe(group);
      const mismatch = await open({ actor_group_id: other });
      expect(mismatch.status).toBe(400);
      expect(mismatch.body.error.code).toBe('ACTOR_GROUP_MISMATCH');
    });
  });

  describe('a session turn', () => {
    test.each(['caller', 'agent'])(
      "run_as: %s is held to the group's policies in every tool call",
      async (runAs) => {
        const agent = runAs === 'agent' ? agentAsAgent : agentAsCaller;
        const actor = await createActor();
        const group = await createGroup({
          members: [actor],
          policy: sessionsOnly,
        });
        const inGroup = await openSession({ agent, actor, group });
        const outside = await openSession({ agent, actor });

        const capped = await readInSession({ session: inGroup.body.id });
        expect(capped.status).toBe(200);
        expect(resultOf(capped).error).toMatchObject({
          code: 'FORBIDDEN',
          meta: { denied_by: { type: 'actor_group', id: group } },
        });

        const free = await readInSession({ session: outside.body.id });
        expect(resultOf(free).id).toBe(documentId);
      }
    );

    test('is refused once its actor is removed, and outside the group runs on', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [actor] });
      const inGroup = await openSession({ actor, group });
      const outside = await openSession({ actor });
      const allowed = await readInSession({ session: inGroup.body.id });
      expect(resultOf(allowed).id).toBe(documentId);

      await removeMember({ group, actor });

      const refused = await readInSession({ session: inGroup.body.id });
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('ACTOR_GROUP_MEMBERSHIP_REQUIRED');
      const free = await readInSession({ session: outside.body.id });
      expect(resultOf(free).id).toBe(documentId);
    });

    test("is refused for a message's author outside the group", async () => {
      const actor = await createActor();
      const guest = await createActor();
      const group = await createGroup({ members: [actor] });
      const session = await openSession({ actor, group });

      const authored = await turn
        .api()
        .post(`/api/v1/sessions/${session.body.id}/messages`)
        .send({ message: 'hello', actor_id: guest });
      expect(authored.status).toBe(403);
      expect(authored.body.error.code).toBe('ACTOR_GROUP_MEMBERSHIP_REQUIRED');
    });

    test('started by a token of another group is refused', async () => {
      const actor = await createActor();
      const group = await createGroup({ members: [actor] });
      const other = await createGroup({ members: [actor] });
      const session = await openSession({ actor, group });

      const res = await readInSession({
        session: session.body.id,
        client: await asActor({ actor, group: other }),
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_GROUP_MISMATCH');
    });
  });
});
