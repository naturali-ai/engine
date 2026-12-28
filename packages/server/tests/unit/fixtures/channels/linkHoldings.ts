import { oauthBuilders } from '../actorUnions';
import { testGrant } from '../bootstrap';
import { createPlaybookCase } from '../playbookCase';
import { nextPerson, type startLinkFlow } from './linkFlow';

/** What an actor holds when its chat is linked, and whose it is after. */

type LinkFlow = Awaited<ReturnType<typeof startLinkFlow>>;

const createPlaybook = async (link: LinkFlow): Promise<string> => {
  const { adminToken, post, projectId } = link.flow.project;
  return post('/api/v1/playbooks', {
    project_id: projectId,
    name: `link-cases-${nextPerson()}`,
    policy_ids: await testGrant({ token: adminToken }),
    definition: {
      nodes: [
        {
          id: 'profile',
          title: 'Profile',
          kind: 'collect',
          final: true,
          inputs: [
            {
              name: 'cnpj',
              schema: { type: 'string' },
              required: true,
              source: 'manual',
            },
          ],
        },
      ],
    },
  });
};

/** Connects accounts of a provider of the run's own, until closed. */
export const startConnections = async (link: LinkFlow) => {
  const { admin, projectId } = link.flow.project;
  const { connect, oauth, oauthClient } = await oauthBuilders({
    turn: {
      projectId,
      unique: (name) => {
        return `link-${name}-${nextPerson()}`;
      },
    },
    created: async (path, body) => {
      const res = await admin.post(path).send(body);
      expect(res.status).toBe(201);
      return res.body;
    },
  });
  const clientId = await oauthClient();
  return {
    connect: (actorId: string): Promise<string> => {
      return connect({ actorId, clientId });
    },
    /** Starts a connection the person never completes. */
    begin: async (actorId: string): Promise<void> => {
      const res = await admin
        .post('/api/v1/oauth-connections')
        .send({ oauth_client_id: clientId, actor_id: actorId });
      expect(res.status).toBe(201);
    },
    close: oauth.close,
  };
};

export const startHoldings = async (link: LinkFlow) => {
  const { admin, post, projectId } = link.flow.project;
  const playbookId = await createPlaybook(link);
  const storeId = await post('/api/v1/memory-stores', {
    project_id: projectId,
    name: `link-memories-${nextPerson()}`,
  });
  let sequence = 0;

  const openCase = async (actorId: string): Promise<string> => {
    sequence += 1;
    const res = await createPlaybookCase({
      client: admin,
      playbookId,
      body: { actor_id: actorId, subject: `subject ${sequence}` },
    });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const remember = (actorId: string): Promise<string> => {
    sequence += 1;
    return post('/api/v1/memories', {
      memory_store_id: storeId,
      content: `fact ${sequence}`,
      actor_id: actorId,
    });
  };

  /** Whose the thing at a path is: an actor's id, or `null` once it is gone. */
  const ownerOf = async (path: string): Promise<string | null> => {
    const res = await admin.get(path);
    if (res.status === 404) return null;
    expect(res.status).toBe(200);
    return res.body.actor_id;
  };

  /** How many cases the actor has. */
  const casesOf = async (actorId: string): Promise<number> => {
    const res = await admin.get(
      `/api/v1/playbook-cases?playbook_id=${playbookId}&actor_id=${actorId}`
    );
    expect(res.status).toBe(200);
    return res.body.data.length;
  };

  return {
    openCase,
    remember,
    casesOf,
    caseOwner: (id: string) => {
      return ownerOf(`/api/v1/playbook-cases/${id}`);
    },
    memoryOwner: (id: string) => {
      return ownerOf(`/api/v1/memories/${id}`);
    },
    /** Names the actor in a policy, which refuses its union. */
    nameInPolicy: async (actorId: string): Promise<void> => {
      const res = await admin.post('/api/v1/policies').send({
        document: {
          statement: [
            {
              effect: 'Allow',
              action: ['actors:GetActor'],
              resource: [`srn:project/${projectId}/actor/${actorId}`],
            },
          ],
        },
      });
      expect(res.status).toBe(201);
    },
  };
};
