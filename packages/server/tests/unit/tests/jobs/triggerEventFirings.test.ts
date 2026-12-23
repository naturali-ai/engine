import { randomUUID } from 'node:crypto';

import { db } from 'src/db';
import { emitEvents } from 'src/lib/eventBus';
import { asCustomEventName } from 'src/lib/naturaliEngineEvents';
import { enqueue } from 'src/lib/queue';
import { triggerFirings } from 'src/lib/triggerFiringQueue';
import { triggerAuthorityIn } from 'src/lib/triggerFirings';
import { settleUnqueuedFirings } from 'src/lib/triggerUnqueuedFirings';
import { storedAuthority } from 'src/lib/workAuthority';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

const EVENT_NAME = 'durable.tick';
const MINUTE_MS = 60_000;
const LAPSED = new Date('2020-01-01T00:00:00.000Z');

const later = (ms: number) => {
  return new Date(Date.now() + ms);
};

/**
 * One firing per (event, trigger), and the firings a process of the previous
 * release left with no queue item, which the scheduler's tick takes over. What
 * such a process leaves is written rather than caused; outcomes are read back
 * through `GET /api/v1/trigger-firings/:firing_id`.
 */

type Firing = {
  id: string;
  status: string;
  attempts: number;
  error: Record<string, unknown> | null;
};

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

  /** A firing whose process went away: claimed, never finished. */
  const strandedFiring = async (args: {
    trigger: InstanceType<typeof db.Trigger>;
    status?: string;
    source?: string;
    attempts?: number;
    causationChain?: string[] | null;
    leaseExpiresAt?: Date | null;
  }): Promise<string> => {
    const firing = await db.TriggerFiring.create({
      // What the writer stores: the trigger's own authority.
      authority: await storedAuthority({
        authority: await triggerAuthorityIn({
          triggerPublicId: args.trigger.publicId as string,
          projectId: args.trigger.projectId as number,
        }),
        projectId: args.trigger.projectId as number,
      }),
      triggerId: args.trigger.id as number,
      projectId: args.trigger.projectId as number,
      source: args.source ?? 'event',
      status: args.status ?? 'queued',
      input: { event: EVENT_NAME },
      result: null,
      error: null,
      idempotencyKey: `${randomUUID()}:${args.trigger.publicId as string}`,
      causationChain:
        args.causationChain === undefined ? [] : args.causationChain,
      attempts: args.attempts ?? 1,
      leaseExpiresAt:
        args.leaseExpiresAt === undefined ? LAPSED : args.leaseExpiresAt,
      startedAt: null,
      completedAt: null,
    });
    return firing.publicId as string;
  };

  const getFiring = async (firingId: string): Promise<Firing> => {
    const res = await asUser().get(`/api/v1/trigger-firings/${firingId}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  /** The queue runs it detached, so poll the firing. */
  const waitForTerminal = (firingId: string): Promise<Firing> => {
    return pollUntil({
      read: () => {
        return getFiring(firingId);
      },
      done: (firing) => {
        return firing.status === 'completed' || firing.status === 'failed';
      },
    });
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

  describe('settleUnqueuedFirings → a firing the previous release left', () => {
    test.each(['queued', 'running'])(
      'an event one %s past its lease is queued and run',
      async (status) => {
        const firingId = await strandedFiring({
          trigger: await createEventTrigger(),
          status,
        });

        await settleUnqueuedFirings();

        const settled = await waitForTerminal(firingId);
        expect(settled.status).toBe('completed');
        expect(settled.attempts).toBe(2);
      },
      60_000
    );

    test('overlapping ticks run it once', async () => {
      const firingId = await strandedFiring({
        trigger: await createEventTrigger(),
      });

      await Promise.all([settleUnqueuedFirings(), settleUnqueuedFirings()]);

      // Each start adds an attempt, so a second one would read 3.
      expect((await waitForTerminal(firingId)).attempts).toBe(2);
    }, 60_000);

    test('a schedule or webhook one never started is run', async () => {
      const trigger = await createEventTrigger();
      for (const source of ['schedule', 'webhook']) {
        const firingId = await strandedFiring({
          trigger,
          source,
          leaseExpiresAt: null,
          causationChain: null,
        });
        await settleUnqueuedFirings({ now: later(5 * MINUTE_MS) });
        expect((await waitForTerminal(firingId)).status).toBe('completed');
      }
    }, 60_000);

    test('one whose holder may be alive is left alone', async () => {
      const trigger = await createEventTrigger();
      const leased = await strandedFiring({
        trigger,
        status: 'running',
        leaseExpiresAt: later(24 * 60 * MINUTE_MS),
      });
      const started = await strandedFiring({
        trigger,
        source: 'webhook',
        status: 'running',
        leaseExpiresAt: null,
      });
      const manual = await strandedFiring({
        trigger,
        source: 'manual',
        leaseExpiresAt: null,
      });

      await settleUnqueuedFirings({ now: later(5 * MINUTE_MS) });

      expect((await getFiring(leased)).status).toBe('running');
      expect((await getFiring(started)).status).toBe('running');
      expect((await getFiring(manual)).status).toBe('queued');
    });

    test('one that cannot be run again is closed as abandoned', async () => {
      const trigger = await createEventTrigger();
      const abandoned = [
        // An event one out of attempts, and two an hour old.
        await strandedFiring({ trigger, attempts: 3 }),
        await strandedFiring({
          trigger,
          source: 'webhook',
          status: 'running',
          leaseExpiresAt: null,
        }),
        await strandedFiring({
          trigger,
          source: 'manual',
          leaseExpiresAt: null,
        }),
      ];

      await settleUnqueuedFirings({ now: later(61 * MINUTE_MS) });

      for (const firingId of abandoned) {
        expect(await getFiring(firingId)).toMatchObject({
          status: 'failed',
          error: { code: 'TRIGGER_FIRING_ABANDONED' },
        });
      }
    });

    test('one the queue holds is left to it', async () => {
      const trigger = await createEventTrigger();
      const firingId = await strandedFiring({
        trigger,
        source: 'webhook',
        leaseExpiresAt: null,
      });
      await enqueue({
        queue: triggerFirings,
        group: firingId,
        dedupeKey: firingId,
        payload: { firing_id: firingId },
      });

      await settleUnqueuedFirings({ now: later(61 * MINUTE_MS) });

      expect((await getFiring(firingId)).status).toBe('queued');
    });
  });
});
