import type { JsonObject, Supervision } from 'src/index';

import { describeKind } from '../explorer/holds';
import { publication } from '../explorer/publication';
import { type Edit, withRow } from '../explorer/samples';
import {
  at,
  decided,
  inState,
  reading,
  run,
  sent,
  start,
} from '../fixtures/supervision';

const READY = { content_ready: true };

const GRANTED = { ...READY, approval: 'granted' };

const worldOf = (args: Parameters<typeof publication>[0]) => {
  return (edit?: Edit) => {
    return publication(args, edit);
  };
};

const watching = (id: string, change?: JsonObject): Edit => {
  const rows = 'watching/on/tick/rows';
  return withRow({ kind: 'publication', at: rows, id, change });
};

const { rows } = publication({ due: 3 }).kind.machine.states.watching.on.tick;

/** The row that publishes, without one of its three conditions. */
const dueWithout = (index: number): Edit => {
  const due = rows.find(({ id }) => {
    return id === 'due';
  });
  const { and } = Object(due?.when);
  return watching('due', { when: { and: and.toSpliced(index, 1) } });
};

const FACTS = [
  ['terms', 'desk.terms'],
  ['desk', 'desk.standing'],
  ['channel', 'channel.post'],
] as const;

type Said = {
  terms?: JsonObject;
  standing?: JsonObject;
  status?: string | null;
};

const readingsOf = ({ terms, standing, status = 'scheduled' }: Said) => {
  const values: JsonObject[] = [
    { publish_at: at(10), approval_required: true, ...terms },
    { content_ready: true, approval: 'granted', suspended: false, ...standing },
    { status },
  ];
  return FACTS.map(([stream_id, name], index) => {
    const value = values[index];
    const recorded_at = at(1);
    return reading({ stream_id, name, subject: 'post:1', value, recorded_at });
  });
};

const answerTo = (said: Said) => {
  const { kind, config } = publication({ due: 0 });
  const supervision = start({ kind, config });
  return run({ kind, supervision, readings: readingsOf(said), now: at(1) });
};

describe('a post goes out approved, and on time', () => {
  describeKind({
    kind: publication({ due: 0 }).kind,
    worlds: {
      'nothing made yet': worldOf({ due: 6 }),
      'a client who may reject': worldOf({
        due: 4,
        desk: READY,
        turns: ['rejects'],
      }),
      'a campaign that stops': worldOf({
        due: 3,
        desk: GRANTED,
        turns: ['suspends'],
      }),
      'no approval to ask for': worldOf({
        due: 4,
        approval_required: false,
      }),
    },
    spare: ['nothing_to_resolve', 'nothing_to_settle', 'unsupported'],
    people: ['resolve', 'settle'],
    defects: [
      [
        'a suspended campaign goes on',
        'a campaign that stops',
        watching('suspended'),
        'works on a suspended campaign',
      ],
      [
        'it goes out before it is ready',
        'no approval to ask for',
        dueWithout(0),
        'publishes what is not ready',
      ],
      [
        'it goes out before it is approved',
        'a client who may reject',
        dueWithout(1),
        'publishes what is not ready',
      ],
      [
        'it goes out before its window',
        'a campaign that stops',
        dueWithout(2),
        'publishes too early',
      ],
      [
        'it goes out after its time',
        'no approval to ask for',
        watching('past-deadline'),
        'acts after its time',
      ],
      [
        'a silent production is given up by the clock',
        'nothing made yet',
        { set: { '/machine/states/producing/timeout/to': 'watching' } },
        'acts with an action open',
      ],
      [
        'a post that never went out stays open once settled',
        'a campaign that stops',
        withRow({
          kind: 'publication',
          at: 'review_action/on/settle/rows',
          id: 'undone',
          change: { settle: false },
        }),
        'acts with an action open',
      ],
    ],
  });

  const near = { publish_at: at(2) };

  test.each<[string, Said, string]>([
    [
      'published',
      { status: 'published', standing: { suspended: true } },
      'published',
    ],
    ['suspended', { standing: { suspended: true } }, 'suspended'],
    ['publish-at-invalid', { terms: { publish_at: null } }, 'unsupported'],
    ['deadline-passed', { terms: { publish_at: at(0) } }, 'past_deadline'],
    ['publish', { terms: near }, 'due'],
    [
      'publish',
      {
        terms: { ...near, approval_required: false },
        standing: { approval: null },
      },
      'due',
    ],
    ['at-risk', { terms: near, standing: { content_ready: null } }, 'at_risk'],
    ['at-risk', { terms: near, standing: { approval: 'rejected' } }, 'at_risk'],
    [
      'content-not-ready',
      { standing: { content_ready: false } },
      'content_missing',
    ],
    [
      'approval-missing',
      { standing: { approval: 'pending' } },
      'approval_missing',
    ],
    ['else', {}, 'scheduled'],
    // What a source leaves out is not true, and stops nothing.
    ['else', { standing: { suspended: null }, status: null }, 'scheduled'],
  ])('answers the row %s of the draft: %j', (_, said, reason) => {
    expect(decided(answerTo(said)).reason).toBe(reason);
  });

  test.each(['producing', 'approving'])(
    'does not wait in %s once its time is near',
    (state) => {
      const { kind, config } = publication({ due: 0 });
      const supervision = inState(start({ kind, config }), state, {
        open_action: 1,
        response: 'produce',
      });
      const readings = readingsOf({ terms: { publish_at: at(1) } });
      const result = run({ kind, supervision, readings, now: at(0) });
      expect(decided(result)).toMatchObject({
        reason: 'awaiting_effect',
      });
      const late = run({
        kind,
        supervision,
        readings: readingsOf({ terms: { publish_at: at(1.5) } }),
        now: at(1),
      });
      expect(late.record.decision.state_to).toBe('review_action');
    }
  );

  const confirmed = { reason: 'confirmed', state_to: 'watching' };

  const OPEN: [response: string, state: string, waits: string][] = [
    ['produce', 'producing', 'awaiting_effect'],
    ['produce', 'review_action', 'in_review'],
    ['approve', 'approving', 'awaiting_effect'],
    ['approve', 'review_action', 'in_review'],
    ['publish', 'publishing', 'awaiting_effect'],
    ['publish', 'review_action', 'in_review'],
  ];

  /** Only the effect of each action is there, or everything but it. */
  const EFFECTS: Record<string, { done: Said; others: Said }> = {
    produce: {
      done: { standing: { approval: null } },
      others: { standing: { content_ready: null }, status: 'published' },
    },
    approve: {
      done: { standing: { content_ready: null } },
      others: { standing: { approval: null }, status: 'published' },
    },
    publish: {
      done: { standing: { content_ready: null }, status: 'published' },
      others: { status: null },
    },
  };

  test.each(OPEN)(
    'to %s, in %s, ends by its own effect, and by its cause',
    (response, state, waits) => {
      const { kind, config } = publication({ due: 0 });
      const now = at(1);
      const supervision: Supervision = {
        ...inState(start({ kind, config }), state, {
          entered_at: now,
          open_action: 1,
          response,
        }),
        last_action: { generation: 1, evaluated_at: now, seen: {} },
      };
      const answer = (said: Said, causation: string | null) => {
        const readings = readingsOf(said).map((each) => {
          return { ...each, causation };
        });
        return decided(run({ kind, supervision, readings, now }));
      };
      const cause = 'supervision:sup_1:1';
      const { done, others } = EFFECTS[response];
      // With no time to go out, no risk is near.
      const terms = { publish_at: null };
      expect(answer(done, cause)).toMatchObject(confirmed);
      expect(answer({ ...others, terms }, cause)).toMatchObject({
        reason: waits,
        state_to: state,
      });
      expect(answer({ ...done, terms }, null).reason).toBe(waits);
    }
  );

  test('orders it once, though the channel says that it is not out', () => {
    const near = readingsOf({ terms: { publish_at: at(2) } });
    const { kind, config } = publication({ due: 0 });
    const supervision = start({ kind, config });
    const first = run({ kind, supervision, readings: near, now: at(1) });
    expect(first.action).toEqual({ response: 'publish' });
    const review = inState(first.supervision, 'review_action');
    const reasons = ['done', 'cancelled'].map((outcome) => {
      const event = sent('settle', { outcome, note: '' }, 'r');
      const settled = run({
        kind,
        supervision: review,
        event,
        now: at(1),
      }).supervision;
      const later = near.map((each) => {
        return { ...each, stream_seq: 2, recorded_at: at(2) };
      });
      const next = run({
        kind,
        supervision: settled,
        readings: later,
        now: at(2),
      });
      return decided(next).reason;
    });
    expect(reasons).toEqual(['published', 'due']);
  });
});
