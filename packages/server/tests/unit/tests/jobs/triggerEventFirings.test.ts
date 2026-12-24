import { randomUUID } from 'node:crypto';

import { db } from 'src/db';
import { emitEvents } from 'src/lib/eventBus';
import { asCustomEventName } from 'src/lib/naturaliEngineEvents';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

const EVENT_NAME = 'durable.tick';

/** One firing per (event, trigger), however often the event is delivered. */

describe('Durable event firings', () => {
  let userToken: string;
  let projectId: string;
  let projectDbId: number;
  let inertOrchestrationId: string;
  let userPolicyId: string;
  let seq = 0;

  const asUser = () => {
    return authenticatedTestClient(userToken);
  };

  const createEventTrigger = async () => {
    seq += 1;
    const res = await asUser()
      .post('/api/v1/triggers')
      .send({
        project_id: projectId,
        name: `durable-${seq}`,
        type: 'event',
        events: [EVENT_NAME],
        policy_ids: [userPolicyId],
        target_type: 'orchestration',
        target_id: inertOrchestrationId,
      });
    expect(res.status).toBe(201);
    const row = await db.Trigger.findOne({ where: { publicId: res.body.id } });
    return row!;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'durablefire',
      policyActions: [
        'orchestrations:CreateOrchestration',
        'orchestrations:StartRun',
        'orchestrations:GetRun',
        'triggers:CreateTrigger',
        'triggers:ListTriggerFirings',
        'triggers:GetTriggerFiring',
      ],
      createNoPermUser: false,
    });
    userToken = setup.userToken;
    projectId = setup.projectId;
    userPolicyId = setup.policyId;
    projectDbId = (await db.Project.findOne({
      where: { publicId: projectId },
    }))!.id as number;

    const orchestration = await asUser()
      .post('/api/v1/orchestrations')
      .send({
        project_id: projectId,
        name: 'durable-inert',
        nodes: [{ id: 'noop', type: 'transform', expression: 42 }],
        edges: [],
      });
    expect(orchestration.status).toBe(201);
    inertOrchestrationId = orchestration.body.id;
  }, 60_000);

  describe('an event delivered twice → one firing', () => {
    test('the second delivery of the same event reserves nothing', async () => {
      const trigger = await createEventTrigger();
      const emit = (id: string) => {
        void emitEvents({
          transaction: null,
          events: [
            {
              id,
              type: asCustomEventName({ name: EVENT_NAME }),
              projectId: projectDbId,
              projectPublicId: projectId,
              resourceType: 'orchestration_run',
              resourceId: `run_durable_${id}`,
              name: `srn:project/${projectId}/orchestration/${inertOrchestrationId}/orchestration_run/run_durable_${id}`,
              data: {},
              timestamp: new Date().toISOString(),
            },
          ],
        });
      };
      const listFirings = async () => {
        const res = await asUser().get(
          `/api/v1/trigger-firings?trigger_id=${trigger.publicId as string}`
        );
        expect(res.status).toBe(200);
        return res.body.data as Array<{ status: string }>;
      };
      const waitForSettled = async (count: number) => {
        await pollUntil({
          read: listFirings,
          done: (firings) => {
            return (
              firings.filter((firing) => {
                return firing.status === 'completed';
              }).length >= count
            );
          },
        });
      };

      const redelivered = randomUUID();
      emit(redelivered);
      await waitForSettled(1);

      emit(redelivered);
      // A distinct event behind the duplicate: once its firing settles, the
      // duplicate has had its reservation refused.
      emit(randomUUID());
      await waitForSettled(2);

      expect(await listFirings()).toHaveLength(2);
    }, 60_000);
  });
});
