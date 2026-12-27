import { changeGate } from '../explorer/gate';
import { describeKind } from '../explorer/holds';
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

const REPORT = {
  passed: ['test'],
  violations: [],
  worse: [],
  against: 'main',
};

const STATES = '/machine/states';

const judging = (id: string, change?: Edit['set']): Edit => {
  const at = 'judging/on/tick/rows';
  return withRow({ kind: 'change-gate', at, id, change });
};

const { kind } = changeGate([]);

/** The gate without one of what it asks of a change. */
const notAsking = (index: number): Edit => {
  const approved = kind.machine.states.judging.on.tick.rows.find(({ id }) => {
    return id === 'approved';
  });
  const { and } = Object(approved?.when);
  return judging('approved', { when: { and: and.toSpliced(index, 1) } });
};

const worldOf = (...revisions: string[]) => {
  return (edit?: Edit) => {
    return changeGate(revisions, edit);
  };
};

describe('a change enters by the gate', () => {
  describeKind({
    kind,
    worlds: {
      'a better one, then a poorer': worldOf('better', 'sound'),
      'one that nobody tested': worldOf('untested'),
      'a new violation, and one from outside': worldOf('violates', 'outside'),
      'one that worsens what is protected': worldOf('worsens'),
      'one from outside': worldOf('better', 'outside'),
      'a better one from outside': worldOf('steady', 'outside'),
      'a floor above the base': (edit) => {
        return changeGate(['steady', 'better'], edit, 2);
      },
    },
    spare: ['nothing_to_settle'],
    people: ['break_glass', 'resolve', 'settle'],
    defects: [
      [
        'nobody asks for the tests',
        'one that nobody tested',
        notAsking(0),
        'an untested change enters',
      ],
      [
        'a new violation counts as an old one',
        'a new violation, and one from outside',
        notAsking(1),
        'a new violation enters',
      ],
      [
        'nothing is protected',
        'one that worsens what is protected',
        notAsking(2),
        'what is protected gets worse',
      ],
      [
        'the first revision proposed enters',
        'a better one, then a poorer',
        withRow({
          kind: 'change-gate',
          at: 'judging/on/propose/rows',
          id: 'replaced',
          change: { set: { attempts: { var: 'memory.attempts' } } },
        }),
        'merges what nobody asks for',
      ],
      [
        'only the base is looked at',
        'a floor above the base',
        notAsking(3),
        'the score falls',
      ],
      [
        'the best score is not kept',
        'a better one, then a poorer',
        withRow({
          kind: 'change-gate',
          at: 'merged/on/tick/rows',
          id: 'accepted',
          change: { set: { base: { var: 'memory.candidate' }, attempts: 0 } },
        }),
        'forgets the best score',
      ],
      [
        'only the floor is looked at',
        'a better one from outside',
        notAsking(4),
        'the score falls',
      ],
      [
        'a report against another base is taken',
        'one from outside',
        judging('stale'),
        'what is protected gets worse',
      ],
      [
        'what is there already is merged again',
        'a better one, then a poorer',
        judging('already'),
        'two merges alive',
      ],
      [
        'one attempt too many',
        'a new violation, and one from outside',
        judging('exhausted'),
        'an attempt too many',
      ],
      [
        'what a person adopts is not kept',
        'one from outside',
        withRow({
          kind: 'change-gate',
          at: 'review/on/resolve/rows',
          id: 'adopted',
          change: { set: { attempts: 0 } },
        }),
        'adopts another revision',
      ],
      [
        'a silent merge is given up by the clock',
        'a better one, then a poorer',
        { set: { [`${STATES}/merging/timeout/to`]: 'idle' } },
        'acts with an action open',
      ],
      [
        'nobody ever settles the merge',
        'a better one, then a poorer',
        {
          remove: [`${STATES}/review_merge/on/settle`],
          set: { [`${STATES}/review_merge/confirm/tick`]: [] },
        },
        'has no way back',
      ],
    ],
  });

  test('to break the glass for the base leaves the review to a person', () => {
    const { kind, config } = changeGate([]);
    const supervision = inState(start({ kind, config }), 'review');
    const input = { revision: 'main', note: 'n' };
    const event = sent('break_glass', input, 'r');
    expect(decided(run({ kind, supervision, event, now: at(0) }))).toEqual({
      status: 'WAIT',
      reason: 'already_merged',
      state_to: 'review',
      rule_id: 'already',
    });
  });

  test.each(['idle', 'review'])(
    'to break the glass in %s keeps no score of another change',
    (state) => {
      const { kind, config } = changeGate([]);
      const supervision = inState(start({ kind, config }), state, { score: 5 });
      const input = { revision: 'new', note: 'n' };
      const event = sent('break_glass', input, 'r');
      const result = run({ kind, supervision, event, now: at(0) });
      expect(decided(result).reason).toBe('glass_broken');
      expect(result.supervision.memory.score).toBe(0);
    }
  );

  test('a change below the best score waits, though its base is lower', () => {
    const { kind, config } = changeGate([]);
    const supervision = inState(start({ kind, config }), 'judging', {
      candidate: 'new',
      floor: 3,
    });
    const scored = (revision: string, score: number, stream_seq: number) => {
      return reading({
        recorded_at: at(0),
        stream_seq,
        subject: 'repo:1',
        name: 'ci.report',
        revision,
        value: { ...REPORT, score },
      });
    };
    const reasonOf = (score: number) => {
      const readings = [scored('main', 1, 1), scored('new', score, 2)];
      return decided(run({ kind, supervision, readings, now: at(0) })).reason;
    };
    expect([reasonOf(2), reasonOf(3)]).toEqual(['rejected', 'approved']);
  });
});
