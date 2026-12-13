import { db } from 'src/db';
import { saveTrace } from 'src/lib/traces';
import { serializeWorkAuthority } from 'src/lib/workAuthority';

import { approvalAnswer, openApproval } from '../../fixtures/approvalDecisions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  authenticatedTestClient,
  workAuthorityOf,
  workClient,
} from '../../testClient';

// A decision is never answered by the work it holds; any other caller,
// in-process work included, answers as its policies allow.

describe('POST /api/v1/decisions/{decision_id}/answer from in-process work', () => {
  let adminToken: string;
  let projectId: string;
  let projectInternalId: number;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'selfanswer',
      policyActions: ['deciders:GetDecision', 'deciders:AnswerDecision'],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    const project = await db.Project.findOne({
      where: { publicId: projectId },
    });
    projectInternalId = project!.id as number;
  });

  const seed = (
    args: {
      source?: {
        type: 'generation' | 'orchestration_run' | 'task' | 'playbook_case';
        id: string;
      };
    } = {}
  ) => {
    return openApproval({ projectId: projectInternalId, ...args });
  };

  const workOf = async (args: { work?: string; generation?: string }) => {
    const me =
      await authenticatedTestClient(adminToken).get('/api/v1/users/me');
    return workClient(
      workAuthorityOf({
        project: projectId,
        user: me.body.id,
        work: args.work,
      }),
      { generation: args.generation }
    );
  };

  test("another work's approval is answered", async () => {
    const seeded = await seed();
    const work = await workOf({ generation: 'gen_otherworkgen00' });

    const res = await work
      .post(`/api/v1/decisions/${seeded.id}/answer`)
      .send(approvalAnswer({ approved: false, reason: 'no' }));

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
  });

  const agentOnce = (() => {
    let id: Promise<string> | null = null;
    return () => {
      id ??= (async () => {
        const admin = authenticatedTestClient(adminToken);
        const provider = await admin.post('/api/v1/ai-providers').send({
          project_id: projectId,
          name: 'self-answer provider',
          provider: 'ollama',
          default_model: 'stub-model',
          base_url: 'http://127.0.0.1:1',
        });
        const agent = await admin.post('/api/v1/agents').send({
          project_id: projectId,
          ai_provider_id: provider.body.id,
          name: 'self-answer agent',
        });
        return agent.body.id as string;
      })();
      return id;
    };
  })();

  const generationRow = async (args: {
    id: string;
    root?: string;
    work?: string;
  }) => {
    const agentId = await agentOnce();
    const traceId = `trc_${args.id}`;
    await saveTrace({
      traceId,
      projectId: projectInternalId,
      projectPublicId: projectId,
      agentId,
      generationId: args.id,
      steps: [],
    });
    const trace = await db.Trace.findOne({ where: { publicId: traceId } });
    const me =
      await authenticatedTestClient(adminToken).get('/api/v1/users/me');
    await db.Generation.create({
      publicId: args.id,
      projectId: projectInternalId,
      agentPublicId: agentId,
      traceId: trace!.id as number,
      rootGenerationId: args.root ?? null,
      authority: serializeWorkAuthority(
        workAuthorityOf({
          project: projectId,
          user: me.body.id,
          work: args.work,
        })
      ),
      status: 'running',
      startedAt: new Date(),
    });
  };

  test('a continuation in the chain a decision holds cannot answer it', async () => {
    const seeded = await seed({
      source: { type: 'generation', id: 'gen_chainroot00001' },
    });
    await generationRow({
      id: 'gen_chainhop000001',
      root: 'gen_chainroot00001',
    });
    const work = await workOf({ generation: 'gen_chainhop000001' });

    const res = await work
      .post(`/api/v1/decisions/${seeded.id}/answer`)
      .send(approvalAnswer({ approved: true }));

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('DECISION_SELF_ANSWER');
  });

  test("a continuation of an agent turn a run started cannot answer the run's decision", async () => {
    const seeded = await seed({
      source: { type: 'orchestration_run', id: 'orr_runchainroot01' },
    });
    await generationRow({
      id: 'gen_runroot0000001',
      work: 'orr_runchainroot01',
    });
    await generationRow({
      id: 'gen_runhop00000001',
      root: 'gen_runroot0000001',
    });
    const work = await workOf({
      work: 'dec_resumedbyanswer',
      generation: 'gen_runhop00000001',
    });

    const res = await work
      .post(`/api/v1/decisions/${seeded.id}/answer`)
      .send(approvalAnswer({ approved: true }));

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('DECISION_SELF_ANSWER');
  });

  test.each([
    ['generation', 'gen_selfanswer0001', { generation: 'gen_selfanswer0001' }],
    ['orchestration_run', 'orr_selfanswer0001', { work: 'orr_selfanswer0001' }],
    ['task', 'task_selfanswer001', { work: 'task_selfanswer001' }],
  ] as const)(
    'the %s a decision holds cannot answer it',
    async (type, id, answering) => {
      const seeded = await seed({ source: { type, id } });
      const work = await workOf(answering);

      const res = await work
        .post(`/api/v1/decisions/${seeded.id}/answer`)
        .send(approvalAnswer({ approved: true }));

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('DECISION_SELF_ANSWER');
      expect(res.body.error.meta).toEqual({ decision_id: seeded.id });
      const after = await authenticatedTestClient(adminToken).get(
        `/api/v1/decisions/${seeded.id}`
      );
      expect(after.body.status).toBe('pending');
    }
  );
});
