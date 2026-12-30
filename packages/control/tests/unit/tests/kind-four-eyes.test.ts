import { type JsonValue } from 'src/index';

import { changeWorld } from '../explorer/change';
import { describeKind } from '../explorer/holds';
import { fourEyes, withRow } from '../explorer/samples';
import {
  at,
  decided,
  reading,
  run,
  sent,
  start,
  tick,
} from '../fixtures/supervision';

const world = () => {
  return (edit?: Parameters<typeof fourEyes>[0]) => {
    return { ...fourEyes(edit), world: changeWorld };
  };
};

/** The row takes any reading, whatever it says was done. */
const deaf = (state: string, id: string) => {
  return withRow({
    kind: 'four-eyes',
    at: `${state}/confirm`,
    id,
    change: { when: { '==': [{ var: 'inputs.effect.status' }, 'ok'] } },
  });
};

describe('a change that two approve', () => {
  describeKind({
    kind: fourEyes().kind,
    worlds: { 'a change made or refused': world() },
    spare: [],
    people: ['approve', 'propose', 'settle'],
    isPublished: true,
    defects: [
      ...['executing', 'review'].flatMap((state) => {
        const where = state === 'review' ? ', seen late,' : '';
        return [
          [
            `a refused change${where} is recorded as executed`,
            'a change made or refused',
            deaf(state, 'executed'),
            'takes a change that was not made as executed',
          ],
          [
            `a made change${where} is recorded as not applied`,
            'a change made or refused',
            withRow({
              kind: 'four-eyes',
              at: `${state}/confirm`,
              id: 'not-applied',
              change: {
                when: { '!=': [{ var: 'inputs.effect.status' }, '-'] },
              },
            }),
            'takes a change that was made as not applied',
          ],
        ] as [string, string, ReturnType<typeof deaf>, string][];
      }),
    ],
  });

  test.each<[string, JsonValue, string]>([
    ['applied', { applied: true }, 'executed'],
    ['not applied', { applied: false }, 'not_applied'],
    ['of no outcome', {}, 'awaiting_effect'],
    ['of another shape', { applied: 'no' }, 'awaiting_effect'],
  ])('answers a reading %s', (_, value, reason) => {
    const { kind, config } = fourEyes();
    let supervision = start({ kind, config: { ...config, n: 1 } });
    for (const [seconds, event] of [
      [0, sent('propose', { change: 'a' }, 'ana')],
      [1, sent('approve', { proposal: 1 }, 'bia')],
    ] as const) {
      const now = at(seconds);
      supervision = run({ kind, supervision, event, now }).supervision;
    }
    const effect = reading({
      recorded_at: at(2),
      name: 'change.applied',
      subject: 'repo:1',
      causation: 'supervision:sup_1:2',
      value,
    });
    const result = run({
      kind,
      supervision,
      readings: [effect],
      now: at(2),
    });
    expect(decided(result)).toMatchObject({ reason });
    const isOpen = reason === 'awaiting_effect';
    expect(result.supervision.memory.open_action).toBe(isOpen ? 2 : 0);
  });

  test.each([
    [true, 'executed'],
    [false, 'not_applied'],
  ])('ends a review by a reading seen late, applied %s', (applied, reason) => {
    const { kind, config } = fourEyes();
    let supervision = start({ kind, config: { ...config, n: 1 } });
    for (const [seconds, event] of [
      [0, sent('propose', { change: 'a' }, 'ana')],
      [1, sent('approve', { proposal: 1 }, 'bia')],
      [10, tick],
    ] as const) {
      const now = at(seconds);
      supervision = run({ kind, supervision, event, now }).supervision;
    }
    expect(supervision.memory.state).toBe('review');
    const effect = reading({
      recorded_at: at(11),
      name: 'change.applied',
      subject: 'repo:1',
      causation: 'supervision:sup_1:2',
      value: { applied },
    });
    const result = run({
      kind,
      supervision,
      readings: [effect],
      now: at(11),
    });
    expect(decided(result)).toMatchObject({ reason, state_to: 'idle' });
  });
});
