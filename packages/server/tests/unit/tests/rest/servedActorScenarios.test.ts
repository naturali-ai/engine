import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import { fileException } from 'src/lib/exceptions';
import { getMergedOpenApiSpec } from 'src/lib/openapiSpec';

import { openApproval } from '../../fixtures/approvalDecisions';
import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { connectFixtureKinds } from '../../fixtures/channels/connectedKinds';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { seedUsageEvent } from '../../fixtures/quotaSeed';
import {
  type PersonItems,
  type ProjectItems,
  SCENARIOS,
} from '../../fixtures/servedActorScenarios';
import { authenticatedTestClient } from '../../testClient';

const ACTOR_HEADER = 'X-Naturali-Engine-Actor-Id';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type Operation = { method: (typeof METHODS)[number]; template: string };

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null;
};

/** Every operation of the spec, by `operationId`. */
const operations = new Map<string, Operation>(
  Object.entries(getMergedOpenApiSpec().paths).flatMap(([template, item]) => {
    return METHODS.flatMap((method): [string, Operation][] => {
      const operation = isRecord(item) ? item[method] : undefined;
      return isRecord(operation) && typeof operation.operationId === 'string'
        ? [[operation.operationId, { method, template }]]
        : [];
    });
  })
);

const operationOf = (operationId: string): Operation => {
  const operation = operations.get(operationId);
  if (!operation) throw new Error(`No operation ${operationId}`);
  return operation;
};

/**
 * Drives every operation declared `own` as actor A on actor B's item: the
 * credential's policies allow everything, so only the confinement refuses.
 */
describe('Operations a request serving an actor reaches its own items on', () => {
  let adminToken: string;
  let projectKey: string;
  let policyId: string;
  let project: ProjectItems;
  let mine: PersonItems;
  let theirs: PersonItems;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const create = async (
    path: string,
    body: Record<string, unknown>
  ): Promise<string> => {
    const res = await admin().post(path).send(body);
    if (res.status !== 201) {
      throw new Error(`${path} ${res.status} ${JSON.stringify(res.body)}`);
    }
    return res.body.id;
  };

  /** What an operation runs for a person: a tool, a sign-in and a graph. */
  const createRunnableItems = async (projectId: string) => {
    return {
      tool_id: await create('/api/v1/tools', {
        project_id: projectId,
        name: 'served_scenarios',
        type: 'http',
        execute: { url: 'https://tool.example.com/{actor}' },
        parameters: { type: 'object', properties: {} },
      }),
      oauth_client_id: await create('/api/v1/oauth-clients', {
        project_id: projectId,
        name: 'served-scenarios',
        authorize_url: 'https://provider.example.com/authorize',
        token_url: 'https://provider.example.com/token',
        client_id: 'served-client',
        scopes: ['users.read'],
        redirect_uri: 'https://app.example.com/cb',
      }),
      orchestration_id: await create('/api/v1/orchestrations', {
        project_id: projectId,
        name: 'served-scenarios',
        nodes: [{ id: 'hold', type: 'delay', duration: '1h' }],
        edges: [],
      }),
    };
  };

  const createProjectItems = async (projectId: string) => {
    const provider = await create('/api/v1/ai-providers', {
      project_id: projectId,
      name: 'served-scenarios-provider',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
    const store = await admin()
      .post('/api/v1/memory-stores')
      .send({ project_id: projectId, name: 'served-scenarios' });
    return {
      project_id: projectId,
      ai_provider_id: provider,
      agent_id: await create('/api/v1/agents', {
        project_id: projectId,
        ai_provider_id: provider,
        name: 'served-scenarios-agent',
      }),
      playbook_id: await create('/api/v1/playbooks', {
        policy_ids: await testGrant({ token: adminToken }),
        project_id: projectId,
        name: 'served-scenarios',
        definition: {
          knowledge: { document_paths: ['/.system/conversations/'] },
          nodes: [
            {
              id: 'revenue',
              title: 'Revenue',
              kind: 'collect',
              final: true,
              inputs: [
                {
                  name: 'amount',
                  schema: { type: 'number' },
                  required: true,
                  source: 'manual',
                },
              ],
            },
          ],
        },
      }),
      memory_store_id: store.body.id,
      dataset_id: await create('/api/v1/datasets', {
        project_id: projectId,
        name: 'served-scenarios',
      }),
      ...(await createRunnableItems(projectId)),
    };
  };

  const createTurn = async (args: { name: string; actorId: string }) => {
    const [projectRow, agentRow, actorRow] = await Promise.all([
      db.Project.findOne({ where: { publicId: project.project_id } }),
      db.Agent.findOne({ where: { publicId: project.agent_id } }),
      db.Actor.findOne({ where: { publicId: args.actorId } }),
    ]);
    const owner = { projectId: projectRow!.id, agentId: agentRow!.id };
    const trace = await db.Trace.create({
      publicId: `trc_scenario_${args.name}`,
      ...owner,
      fileId: null,
      stepCount: 0,
    });
    const generation = await db.Generation.create({
      publicId: `gen_scenario_${args.name}`,
      ...owner,
      traceId: trace.id,
      startedByActorId: actorRow!.id,
      status: 'completed',
      startedAt: new Date(),
      completedAt: new Date(),
      lastActivityAt: new Date(),
      stopReason: 'stop',
    });
    const event = await seedUsageEvent({
      projectInternalId: projectRow!.id,
      actorInternalId: actorRow!.id,
      work: { generationId: generation.id },
      model: `model-${args.name}`,
      costUsd: '1',
      tokens: { input: 10 },
    });
    const exception = await fileException({
      projectId: projectRow!.id,
      kind: 'guardrail_tripwire',
      title: 'Raised by a turn',
      actorId: args.actorId,
    });
    return {
      generation_id: generation.publicId,
      trace_id: trace.publicId,
      usage_event_id: event.publicId,
      exception_id: exception.id,
    };
  };

  const createActorOwned = async (actorId: string) => {
    const token = await admin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorId,
        audience: actorTokenAudience(),
        policy_ids: [policyId],
      });
    expect(token.status).toBe(201);
    const run = await authenticatedTestClient(token.body.access_token)
      .post('/api/v1/orchestration-runs')
      .send({ orchestration_id: project.orchestration_id });
    expect(run.status).toBe(201);
    return {
      actor_token_id: token.body.id,
      refresh_token: token.body.refresh_token,
      oauth_connection_id: await create('/api/v1/oauth-connections', {
        oauth_client_id: project.oauth_client_id,
        actor_id: actorId,
      }),
      orchestration_run_id: run.body.id,
      access_token: token.body.access_token,
    };
  };

  const subscribeGroup = async (args: { name: string; group: string }) => {
    const nothing = { quotas: [], policy_ids: [] };
    const plan = await create('/api/v1/plans', {
      project_id: project.project_id,
      name: args.name,
      states: { active: nothing, past_due: nothing, ended: nothing },
    });
    const res = await admin().post('/api/v1/subscriptions/events').send({
      project_id: project.project_id,
      external_reference: args.name,
      id: args.name,
      occurred_at: new Date().toISOString(),
      actor_group_id: args.group,
      plan_id: plan,
      status: 'active',
    });
    expect(res.status).toBe(200);
    return res.body.subscription.id;
  };

  const createPersonItems = async (args: {
    name: string;
    sequence: number;
  }): Promise<PersonItems> => {
    const { name } = args;
    const { project_id: projectId, agent_id: agentId } = project;
    const externalId = `person-${name}`;
    const actorId = await create('/api/v1/actors', {
      project_id: projectId,
      name,
      external_id: externalId,
    });
    const session = await create('/api/v1/sessions', {
      agent_id: agentId,
      actor_id: actorId,
    });
    const conversation = await create('/api/v1/conversations', {
      project_id: projectId,
      actor_id: actorId,
    });
    const message = await admin()
      .post(`/api/v1/conversations/${conversation}/messages`)
      .send({ message: `hello from ${name}`, role: 'user' });
    expect(message.status).toBe(201);
    const document = await admin().get(
      `/api/v1/documents/${message.body.document_id}`
    );
    const group = await create('/api/v1/actor-groups', {
      project_id: projectId,
      name: `group of ${name}`,
    });
    const member = await admin()
      .put(`/api/v1/actor-groups/${group}/members/${actorId}`)
      .send({ role: 'admin' });
    expect(member.status).toBeLessThan(300);
    const turn = await createTurn({ name, actorId });
    const created = await createPlaybookCase({
      client: admin(),
      playbookId: project.playbook_id,
      body: { subject: name, actor_id: actorId },
    });
    expect(created.status).toBe(201);
    const projectRow = await db.Project.findOne({
      where: { publicId: projectId },
    });
    const decision = await openApproval({
      projectId: projectRow!.id,
      agentId,
      sessionId: session,
    });
    const subscribed = await subscribeGroup({ name, group });
    return {
      actor_id: actorId,
      subscription_id: subscribed,
      session_id: session,
      conversation_id: conversation,
      document_id: message.body.document_id,
      file_id: document.body.file_id,
      case_id: created.body.id,
      decision_id: decision.id,
      ...turn,
      ...(await createActorOwned(actorId)),
      external_id: externalId,
      memory_id: await create('/api/v1/memories', {
        memory_store_id: project.memory_store_id,
        content: `the fact about ${name}`,
        actor_id: actorId,
      }),
      actor_group_id: group,
      address_id: await create('/api/v1/addresses', {
        project_id: projectId,
        identifier: `telegram:dm:${args.sequence}`,
        actor_id: actorId,
      }),
    };
  };

  let kinds: ReturnType<typeof connectFixtureKinds>;

  afterAll(() => {
    kinds.disconnect();
  });

  beforeAll(async () => {
    kinds = connectFixtureKinds();
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'servedscenarios',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    project = await createProjectItems(setup.projectId);
    policyId = await create('/api/v1/policies', {
      project_id: project.project_id,
      document: { statement: [{ effect: 'Allow', action: ['*'] }] },
    });
    const key = await admin()
      .post('/api/v1/api-keys')
      .send({ name: 'the server', project_id: project.project_id });
    expect(key.status).toBe(201);
    projectKey = key.body.key;
    mine = await createPersonItems({
      name: 'mine',
      sequence: 1,
    });
    theirs = await createPersonItems({
      name: 'theirs',
      sequence: 2,
    });
  });

  /** The path naming B's item, and the id of the item it is refused by. */
  const pathOf = (template: string): { path: string; item: string | null } => {
    const ids: Record<string, string> = {
      ...project,
      ...theirs,
      version: '1',
    };
    const names = [...template.matchAll(/\{(\w+)\}/g)].map((match) => {
      return match[1];
    });
    const owned = names.filter((name) => {
      return name in theirs;
    });
    return {
      path: template.replace(/\{(\w+)\}/g, (_, name: string) => {
        return ids[name] ?? 'any';
      }),
      item: owned.length > 0 ? ids[owned[0]] : null,
    };
  };

  const send = async (args: {
    token: string;
    operationId: string;
    serves?: string;
  }) => {
    const { method, template } = operationOf(args.operationId);
    const { path, item } = pathOf(template);
    const { query, body } = SCENARIOS[args.operationId].request({
      theirs,
      project,
    });
    const call = authenticatedTestClient(args.token)[method](path);
    if (args.serves) call.set(ACTOR_HEADER, args.serves);
    if (query) call.query(query);
    const res = await (body ? call.send(body) : call);
    return { res, item };
  };

  const idsOfTheirs = () => {
    return Object.values(theirs);
  };

  /** Each credential that serves A: their own token, and the server's key naming them. */
  const SERVING = {
    'the access token': () => {
      return { token: mine.access_token };
    },
    'a project key naming the actor': () => {
      return { token: projectKey, serves: mine.actor_id };
    },
  };

  test.each(
    Object.entries(SERVING).flatMap(([credential, serving]) => {
      return Object.keys(SCENARIOS).map((operationId) => {
        return { credential, operationId, serving };
      });
    })
  )('$operationId with $credential', async ({ operationId, serving }) => {
    const { answers } = SCENARIOS[operationId];
    const { res, item } = await send({ ...serving(), operationId });
    const text = JSON.stringify(res.body) + (res.text ?? '');

    if (answers.is === 'refused') {
      expect({ status: res.status, code: res.body.error?.code }).toEqual({
        status: answers.status,
        code: answers.code,
      });
      // The refusal is of B's item, not of something past it in the path.
      if (item && answers.status === 404) {
        expect(res.body.error.message).toContain(item);
      }
      return;
    }
    expect(res.status).toBeLessThan(300);
    for (const id of idsOfTheirs()) expect(text).not.toContain(id);
    if (answers.is === 'narrowed') expect(text).toContain(mine[answers.to]);
  });

  /** Each read of B's item answers a credential serving no actor. */
  test.each(
    Object.keys(SCENARIOS).filter((operationId) => {
      const { method, template } = operationOf(operationId);
      return method === 'get' && !/\{(execution|export)_id\}/.test(template);
    })
  )('%s reaches the item with no actor served', async (operationId) => {
    const { res, item } = await send({ token: adminToken, operationId });
    expect(res.status).toBe(200);
    const { answers } = SCENARIOS[operationId];
    if (answers.is === 'narrowed') {
      const text = JSON.stringify(res.body) + (res.text ?? '');
      expect(text).toContain(theirs[answers.to]);
    } else {
      const { query } = SCENARIOS[operationId].request({ theirs, project });
      expect(item ?? query).toBeTruthy();
    }
  });
});
