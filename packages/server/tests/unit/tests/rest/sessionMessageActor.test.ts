import { db } from '../../../../src/db';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { mockCreateGeneration } from '../../setupTestsAfterEnv';
import { authenticatedTestClient, testClient } from '../../testClient';

const completed = (id: string) => {
  return {
    id,
    traceId: `trc_${id}`,
    status: 'completed' as const,
    output: { model: 'test-model', content: 'ok', finishReason: 'stop' },
  };
};

type GenerationCall = {
  sessionId?: string;
  actorId?: string;
  messages: Array<{ role: string; content: unknown }>;
};

const lastGenerationCall = (): GenerationCall => {
  const calls = mockCreateGeneration.mock.calls;
  return calls[calls.length - 1][0] as GenerationCall;
};

const historyText = (call: GenerationCall): string => {
  return JSON.stringify(call.messages);
};

describe('POST /api/v1/sessions/:session_id/messages with actor_id', () => {
  let adminToken: string;
  let userToken: string;
  let noActorReadToken: string;
  let projectId: string;
  let otherProjectId: string;
  let agentId: string;
  let openerId: string;
  let secondId: string;
  let foreignActorId: string;

  const createActor = async (args: { project: string; name: string }) => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/actors')
      .send({ project_id: args.project, name: args.name });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const openSession = async (args: { autoGenerate: boolean }) => {
    const res = await authenticatedTestClient(userToken)
      .post('/api/v1/sessions')
      .send({
        agent_id: agentId,
        actor_id: openerId,
        auto_generate: args.autoGenerate,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const storedAuthors = async (sessionId: string) => {
    const session = await db.Session.findOne({
      where: { publicId: sessionId },
    });
    const messages = await db.ConversationMessage.findAll({
      where: { conversationId: session!.conversationId, role: 'user' },
      include: [{ model: db.Actor, as: 'actor' }],
      order: [['position', 'ASC']],
    });
    return messages.map((message) => {
      return message.actor?.publicId ?? null;
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'smact',
      policyActions: [
        'agents:CreateAgent',
        'agents:CreateSession',
        'agents:GetSession',
        'agents:SendSessionMessage',
        'actors:GetActor',
      ],
      createOtherProject: true,
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId!;

    const restricted = await setupProjectWithUsers({
      prefix: 'smactnoread',
      policyActions: ['agents:GetSession', 'agents:SendSessionMessage'],
      createNoPermUser: false,
    });
    noActorReadToken = restricted.userToken;

    const provider = await authenticatedTestClient(adminToken)
      .post('/api/v1/ai-providers')
      .send({
        project_id: projectId,
        name: 'Session Actor Provider',
        provider: 'ollama',
        default_model: 'llama3.2',
      });
    const agent = await authenticatedTestClient(userToken)
      .post('/api/v1/agents')
      .send({
        project_id: projectId,
        ai_provider_id: provider.body.id,
        name: 'Session Actor Agent',
      });
    agentId = agent.body.id;

    openerId = await createActor({ project: projectId, name: 'Opener' });
    secondId = await createActor({ project: projectId, name: 'Second' });
    foreignActorId = await createActor({
      project: otherProjectId,
      name: 'Foreign',
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  test('the message is stored with the named author and its turn runs for that actor', async () => {
    const sessionId = await openSession({ autoGenerate: true });
    mockCreateGeneration.mockResolvedValueOnce(completed('gen_smact_01'));

    const res = await authenticatedTestClient(userToken)
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'Fala fi', actor_id: secondId });

    expect(res.status).toBe(201);
    expect(await storedAuthors(sessionId)).toEqual([secondId]);
    const call = lastGenerationCall();
    expect(call.sessionId).toBe(sessionId);
    expect(call.actorId).toBe(secondId);
    expect(historyText(call)).toContain('[Second]: Fala fi');
  });

  test('a two-author history labels each message by its own author', async () => {
    const sessionId = await openSession({ autoGenerate: false });
    const client = authenticatedTestClient(userToken);
    await client
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'I opened this' });
    await client
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'And I joined', actor_id: secondId });
    mockCreateGeneration.mockResolvedValueOnce(completed('gen_smact_02'));

    const res = await client.post(
      `/api/v1/sessions/${sessionId}/generate?wait=true`
    );

    expect(res.status).toBe(200);
    expect(await storedAuthors(sessionId)).toEqual([openerId, secondId]);
    const history = historyText(lastGenerationCall());
    expect(history).toContain('[Opener]: I opened this');
    expect(history).toContain('[Second]: And I joined');
  });

  test("omitted, the message and its turn are the session's actor's", async () => {
    const sessionId = await openSession({ autoGenerate: true });
    mockCreateGeneration.mockResolvedValueOnce(completed('gen_smact_03'));

    const res = await authenticatedTestClient(userToken)
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'Just me' });

    expect(res.status).toBe(201);
    expect(await storedAuthors(sessionId)).toEqual([openerId]);
    expect(lastGenerationCall().actorId).toBeUndefined();
  });

  // A referenced actor that is not found is a bad request field (`errors.md`).
  test("an actor outside the session's project is 400 ACTOR_NOT_FOUND and stores nothing", async () => {
    const sessionId = await openSession({ autoGenerate: true });

    const res = await authenticatedTestClient(userToken)
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'Not here', actor_id: foreignActorId });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('ACTOR_NOT_FOUND');
    expect(await storedAuthors(sessionId)).toEqual([]);
    expect(mockCreateGeneration).not.toHaveBeenCalled();
  });

  test('a non-string actor_id is 400', async () => {
    const sessionId = await openSession({ autoGenerate: true });

    const res = await authenticatedTestClient(userToken)
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'Bad', actor_id: 42 });

    expect(res.status).toBe(400);
  });

  test('the document shape accepts actor_id', async () => {
    const sessionId = await openSession({ autoGenerate: true });

    const res = await authenticatedTestClient(userToken)
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ document_id: 'doc_missing', actor_id: foreignActorId });

    expect(res.body.error.code).not.toBe('VALIDATION_FAILED');
  });

  test('a caller that may not read the named actor is 403', async () => {
    const sessionId = await openSession({ autoGenerate: true });

    const res = await authenticatedTestClient(noActorReadToken)
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'Spoofed', actor_id: secondId });

    expect(res.status).toBe(403);
    expect(await storedAuthors(sessionId)).toEqual([]);
  });

  test('an unauthenticated call is 401', async () => {
    const sessionId = await openSession({ autoGenerate: true });

    const res = await testClient
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'Hi', actor_id: secondId });

    expect(res.status).toBe(401);
  });
});
