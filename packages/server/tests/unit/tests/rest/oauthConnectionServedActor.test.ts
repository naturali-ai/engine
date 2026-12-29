import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { createProjectPolicy } from '../../fixtures/bootstrap';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient } from '../../testClient';

const CONNECTIONS = '/api/v1/oauth-connections';
const RETURN_URL = 'https://app.example.com/connected';

const idsOf = (body: { data: { id: string }[] }): string[] => {
  return body.data
    .map((each) => {
      return each.id;
    })
    .sort();
};

/**
 * A request serving an actor reaches only the connections that actor holds
 * and starts one for no one else (`rest/v1/servedActor.ts`).
 */
describe('OAuth connections a request serving an actor reaches', () => {
  let turn: AgentToolTurn;
  let actorA: string;
  let actorB: string;
  let actorToken: string;
  let clientId: string;
  let mine: string;
  let theirs: string;
  /** A sign-in waiting for its callback: a connection of no actor. */
  let nobodys: string;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  const asActor = () => {
    return authenticatedTestClient(actorToken);
  };

  const created = async (route: string, body: object): Promise<string> => {
    const res = await turn.api().post(`/api/v1/${route}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createActor = (): Promise<string> => {
    return created('actors', {
      project_id: turn.projectId,
      name: turn.unique('actor'),
    });
  };

  const createClient = (): Promise<string> => {
    return created('oauth-clients', {
      project_id: turn.projectId,
      name: turn.unique('client'),
      authorize_url: 'https://provider.example.com/authorize',
      token_url: 'https://provider.example.com/token',
      client_id: 'served-client',
      scopes: ['users.read'],
      redirect_uri: 'https://app.example.com/cb',
      identity: {
        provider: 'x',
        userinfo_url: 'https://provider.example.com/me',
        id_path: 'id',
      },
    });
  };

  const connectionsOf = (oauthClientId: string): Promise<number> => {
    return db.OauthConnection.count({
      include: [
        {
          model: db.OauthProviderClient,
          as: 'oauthClient',
          where: { publicId: oauthClientId },
        },
      ],
    });
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    turn = await startAgentToolTurn({ prefix: 'oauthservedactor' });
    clientId = await createClient();
    actorA = await createActor();
    actorB = await createActor();
    mine = await created('oauth-connections', {
      oauth_client_id: clientId,
      actor_id: actorA,
    });
    theirs = await created('oauth-connections', {
      oauth_client_id: clientId,
      actor_id: actorB,
    });
    nobodys = await created('oauth-connections', {
      oauth_client_id: clientId,
      sign_in: true,
      return_url: RETURN_URL,
    });

    const policyId = await createProjectPolicy({
      adminToken: turn.adminToken,
      projectId: turn.projectId,
      actions: ['oauth-connections:*', 'actors:*'],
    });
    const minted = await turn
      .api()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorA,
        audience: actorTokenAudience(),
        policy_ids: [policyId],
      });
    expect(minted.status).toBe(201);
    actorToken = minted.body.access_token;
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    await turn.close();
  });

  describe('GET /api/v1/oauth-connections', () => {
    test("without actor_id lists only the actor's own", async () => {
      const res = await asActor().get(CONNECTIONS);
      expect(res.status).toBe(200);
      expect(idsOf(res.body)).toEqual([mine]);
    });

    test('naming its own actor lists the same', async () => {
      const res = await asActor().get(`${CONNECTIONS}?actor_id=${actorA}`);
      expect(res.status).toBe(200);
      expect(idsOf(res.body)).toEqual([mine]);
    });

    test('naming another actor is 400 ACTOR_MISMATCH', async () => {
      const res = await asActor().get(`${CONNECTIONS}?actor_id=${actorB}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
      expect(res.body.error.meta).toEqual({ actor_id: actorA });
    });

    test('a project credential lists every one, and any actor it names', async () => {
      const every = await turn
        .api()
        .get(`${CONNECTIONS}?project_id=${turn.projectId}`);
      expect(idsOf(every.body)).toEqual([mine, theirs, nobodys].sort());
      const named = await turn
        .api()
        .get(`${CONNECTIONS}?project_id=${turn.projectId}&actor_id=${actorB}`);
      expect(idsOf(named.body)).toEqual([theirs]);
    });
  });

  describe('/api/v1/oauth-connections/:oauth_connection_id', () => {
    const outside: [string, () => string][] = [
      [
        "another actor's",
        () => {
          return theirs;
        },
      ],
      [
        "no actor's",
        () => {
          return nobodys;
        },
      ],
    ];

    test.each(outside)(
      'reading %s is the 404 of an id that names nothing',
      async (_label, target) => {
        const res = await asActor().get(`${CONNECTIONS}/${target()}`);
        const missing = await asActor().get(`${CONNECTIONS}/ocon_missing`);
        expect(res.status).toBe(404);
        expect(missing.status).toBe(404);
        expect(res.body.error.code).toBe(missing.body.error.code);
        expect(res.body.error.message).toBe(
          missing.body.error.message.replace('ocon_missing', target())
        );
      }
    );

    test.each(outside)(
      'deleting %s is 404 and keeps it',
      async (_label, target) => {
        const res = await asActor().delete(`${CONNECTIONS}/${target()}`);
        expect(res.status).toBe(404);
        const kept = await turn.api().get(`${CONNECTIONS}/${target()}`);
        expect(kept.status).toBe(200);
      }
    );

    test("the actor's own is read and deleted", async () => {
      const id = await created('oauth-connections', {
        oauth_client_id: await createClient(),
        actor_id: actorA,
      });
      const read = await asActor().get(`${CONNECTIONS}/${id}`);
      expect(read.status).toBe(200);
      expect(read.body.actor_id).toBe(actorA);
      const deleted = await asActor().delete(`${CONNECTIONS}/${id}`);
      expect(deleted.status).toBe(204);
    });
  });

  describe('POST /api/v1/oauth-connections', () => {
    test.each<[string, () => object]>([
      [
        'naming another actor',
        () => {
          return { actor_id: actorB };
        },
      ],
      [
        "linking another actor's identity",
        () => {
          return { actor_id: actorB, link: true };
        },
      ],
      [
        'naming no actor',
        () => {
          return {};
        },
      ],
    ])('%s is 400 ACTOR_MISMATCH and starts nothing', async (_label, body) => {
      const oauthClientId = await createClient();
      const res = await asActor()
        .post(CONNECTIONS)
        .send({ oauth_client_id: oauthClientId, ...body() });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
      expect(res.body.error.meta).toEqual({ actor_id: actorA });
      expect(await connectionsOf(oauthClientId)).toBe(0);
    });

    test('starting a sign-in, which names no actor, starts one of no actor', async () => {
      const res = await asActor()
        .post(CONNECTIONS)
        .send({
          oauth_client_id: await createClient(),
          sign_in: true,
          return_url: RETURN_URL,
        });
      expect(res.status).toBe(201);
      expect(res.body.actor_id).toBeUndefined();
      const read = await asActor().get(`${CONNECTIONS}/${res.body.id}`);
      expect(read.status).toBe(404);
    });

    test('a sign-in naming another actor is refused and starts nothing', async () => {
      const oauthClientId = await createClient();
      const res = await asActor().post(CONNECTIONS).send({
        oauth_client_id: oauthClientId,
        sign_in: true,
        return_url: RETURN_URL,
        actor_id: actorB,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta).toMatchObject({ field: 'actor_id' });
      expect(await connectionsOf(oauthClientId)).toBe(0);
    });

    test.each([false, true])(
      'naming its own actor starts it (link: %s)',
      async (link) => {
        const res = await asActor()
          .post(CONNECTIONS)
          .send({
            oauth_client_id: await createClient(),
            actor_id: actorA,
            link,
          });
        expect(res.status).toBe(201);
        expect(res.body.actor_id).toBe(actorA);
      }
    );
  });

  describe("a session turn's builtin call", () => {
    let agentId: string;
    let toolName: string;

    beforeAll(async () => {
      const tool = await turn.createTool({
        type: 'builtin',
        execute: undefined,
        parameters: undefined,
        actions: ['create-oauth-connection'],
      });
      toolName = `${tool.name}_create-oauth-connection`;
      agentId = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
      });
    });

    /** What the connect call returned to the model in a turn of actor A. */
    const connectInTurn = async (args: Record<string, unknown>) => {
      const session = await created('sessions', {
        agent_id: agentId,
        actor_id: actorA,
      });
      await created(`sessions/${session}/messages`, {
        message: proposeCalls([{ name: toolName, args }]).content,
      });
      const res = await turn
        .api()
        .post(`/api/v1/sessions/${session}/generate?wait=true`);
      expect(res.status).toBe(200);
      return JSON.parse(res.body.content)[0];
    };

    test('connects an account of its own actor', async () => {
      const result = await connectInTurn({
        oauth_client_id: await createClient(),
        actor_id: actorA,
      });
      expect(result).toMatchObject({ actor_id: actorA, status: 'pending' });
      expect(result.authorize_url).toContain('https://provider.example.com/');
    });

    test('starts none for another actor', async () => {
      const oauthClientId = await createClient();
      const result = await connectInTurn({
        oauth_client_id: oauthClientId,
        actor_id: actorB,
      });
      expect(JSON.stringify(result)).toContain('ACTOR_MISMATCH');
      expect(await connectionsOf(oauthClientId)).toBe(0);
    });
  });
});
