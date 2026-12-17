import crypto from 'node:crypto';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import {
  type CodeReceiver,
  DELIVERY_SECRET,
  startCodeReceiver,
} from '../../fixtures/codeReceiver';
import { authenticatedTestClient } from '../../testClient';

/**
 * Linking under On-Behalf-Of: a tool server's project key, carrying the
 * assertion of a call made for an actor, links an address to that actor; the
 * identity records the key as the credential that made the link.
 */

const HEADER = 'X-Naturali-Engine-On-Behalf-Of';
const DELIVERY_URL_ENV = 'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL';
const DELIVERY_SECRET_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET';
const SAVED_ENV = [
  DELIVERY_URL_ENV,
  DELIVERY_SECRET_ENV,
  'TOOL_ASSERTION_PRIVATE_KEY',
].map((name) => {
  return [name, process.env[name]] as const;
});

describe('Actor auth: link an identity On-Behalf-Of an actor', () => {
  let turn: AgentToolTurn;
  let receiver: CodeReceiver;
  let projectKey: string;
  let projectKeyId: string;
  let mcpToolId: string;
  let mcpPath: string;

  const address = () => {
    return `Person-${crypto.randomUUID()}@Example.com`;
  };

  const createActor = async (): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/actors')
      .send({ project_id: turn.projectId, name: turn.unique('person') });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  /** The assertion a call the key makes for `actorId` sends the tool. */
  const assertionFor = async (actorId: string): Promise<string> => {
    const res = await authenticatedTestClient(projectKey)
      .post(`/api/v1/tools/${mcpToolId}/call`)
      .send({ action: 'echo', input: {}, actor_id: actorId });
    expect(res.status).toBe(200);
    const calls = turn.target.requestsAt(mcpPath).filter((request) => {
      return request.body.method === 'tools/call';
    });
    return calls.at(-1)?.headers['x-naturali-engine-tool-assertion'] as string;
  };

  /** An IAM token the key issues, allowed `actions` only. */
  const tokenAllowing = async (actions: string[]): Promise<string> => {
    const res = await authenticatedTestClient(projectKey)
      .post('/api/v1/iam/tokens')
      .send({ policy: { statement: [{ effect: 'Allow', action: actions }] } });
    expect(res.status).toBe(201);
    return res.body.token;
  };

  const sendLink = (args: {
    credential: string;
    email: string;
    assertion?: string;
  }) => {
    const request = authenticatedTestClient(args.credential).post(
      '/api/v1/actor-auth/link/code'
    );
    if (args.assertion) request.set(HEADER, args.assertion);
    return request.send({ email: args.email });
  };

  const verifyLink = (args: {
    credential: string;
    email: string;
    code: string;
    assertion?: string;
  }) => {
    const request = authenticatedTestClient(args.credential).post(
      '/api/v1/actor-auth/link/verify'
    );
    if (args.assertion) request.set(HEADER, args.assertion);
    return request.send({ email: args.email, code: args.code });
  };

  const lastCode = (email: string): string => {
    const delivery = receiver.lastFor(email.toLowerCase());
    if (!delivery) throw new Error(`no delivery for ${email}`);
    return delivery.body.code;
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    receiver = await startCodeReceiver();
    process.env[DELIVERY_URL_ENV] = receiver.url;
    process.env[DELIVERY_SECRET_ENV] = DELIVERY_SECRET;
    turn = await startAgentToolTurn({ prefix: 'linkobo' });

    mcpPath = `/${turn.unique('mcp')}`;
    turn.target.reply(mcpPath, (body) => {
      const result =
        body.method === 'tools/list'
          ? { tools: [{ name: 'echo' }] }
          : { content: [{ type: 'text', text: '{"ok":true}' }] };
      return { body: { jsonrpc: '2.0', id: body.id, result } };
    });
    const tool = await turn.createTool({
      type: 'mcp',
      execute: undefined,
      parameters: undefined,
      mcp: { url: `${turn.target.baseUrl}${mcpPath}` },
    });
    mcpToolId = tool.id;

    const key = await turn
      .api()
      .post('/api/v1/api-keys')
      .send({ name: 'tool server key', project_id: turn.projectId });
    expect(key.status).toBe(201);
    projectKey = key.body.key;
    projectKeyId = key.body.id;
  });

  afterAll(async () => {
    for (const [name, value] of SAVED_ENV) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await receiver.close();
    await turn.close();
  });

  test('links the address to the served actor, recording the project key', async () => {
    const actorId = await createActor();
    const assertion = await assertionFor(actorId);
    const email = address();

    const sent = await sendLink({ credential: projectKey, email, assertion });
    expect(sent.status).toBe(204);
    const linked = await verifyLink({
      credential: projectKey,
      email,
      code: lastCode(email),
      assertion,
    });

    expect(linked.status).toBe(201);
    expect(linked.body).toMatchObject({
      identity: `email:${email.toLowerCase()}`,
      provider: 'email',
      source: {
        type: 'caller',
        principal_type: 'api_key',
        principal_id: projectKeyId,
      },
    });
    const listed = await turn.api().get(`/api/v1/actors/${actorId}/identities`);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).toContain(email.toLowerCase());
  });

  test('a project key serving no actor is refused', async () => {
    const email = address();

    const send = await sendLink({ credential: projectKey, email });
    const verify = await verifyLink({
      credential: projectKey,
      email,
      code: '123456',
    });

    expect(send.status).toBe(403);
    expect(send.body.error.code).toBe('SERVED_ACTOR_REQUIRED');
    expect(verify.status).toBe(403);
    expect(verify.body.error.code).toBe('SERVED_ACTOR_REQUIRED');
    expect(receiver.lastFor(email.toLowerCase())).toBeUndefined();
  });

  test('a credential denied the link actions is 403, its other calls for the actor still pass', async () => {
    const actorId = await createActor();
    const assertion = await assertionFor(actorId);
    const token = await tokenAllowing(['actors:GetActor']);
    const email = address();

    const send = await sendLink({ credential: token, email, assertion });
    const verify = await verifyLink({
      credential: token,
      email,
      code: '123456',
      assertion,
    });
    const read = await authenticatedTestClient(token)
      .get(`/api/v1/actors/${actorId}`)
      .set(HEADER, assertion);

    expect(send.status).toBe(403);
    expect(send.body.error.code).toBe('FORBIDDEN');
    expect(verify.status).toBe(403);
    expect(verify.body.error.code).toBe('FORBIDDEN');
    expect(read.status).toBe(200);
    expect(receiver.lastFor(email.toLowerCase())).toBeUndefined();
  });
});
