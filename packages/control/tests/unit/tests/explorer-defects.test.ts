import { digest } from 'src/index';

import { explore } from '../explorer/explore';
import type { Decide, Exploring, World } from '../explorer/model';
import {
  type Edit,
  edited,
  fourEyes,
  hastyShelf,
  SHELF,
  stocked,
  withRow,
} from '../explorer/samples';
import { anyCount, stockWorld } from '../explorer/stock';
import { run, tick } from '../fixtures/supervision';

/** The core without the rule that a deadline decides at any event. */
const deafToDeadlines: Decide = (args) => {
  if ((args.event ?? tick) === tick) return run(args);
  const kind = structuredClone(args.kind);
  for (const state of Object.values(kind.machine.states)) delete state.timeout;
  const { kind_digest } = args.supervision;
  const supervision = { ...args.supervision, kind_digest: digest(kind) };
  const result = run({ ...args, kind, supervision });
  return { ...result, supervision: { ...result.supervision, kind_digest } };
};

/** The core without one of the two changes that wake a supervision at once. */
const sleepingAfter = (change: 'memory' | 'state'): Decide => {
  return (args) => {
    const result = structuredClone(run(args));
    const { decision } = result.record;
    const isMoved = decision.state_from !== decision.state_to;
    if (isMoved === (change === 'state')) decision.wake_at = null;
    return result;
  };
};

const STATES = '/machine/states';

/** The approvals that count for nothing: of another proposal, or repeated. */
const TURNED_AWAY = edited(
  'four-eyes',
  {}
).machine.states.proposed.on.approve.rows.slice(0, 3);

/** The quorum is counted by people, and the clock acts on it. */
const CLOCK_ACTS: Edit = {
  set: {
    [`${STATES}/proposed/on/approve/rows`]: [
      ...TURNED_AWAY,
      {
        id: 'count',
        when: true,
        status: 'WAIT',
        reason: 'approval_counted',
        set: {
          approvers: {
            append: [
              { var: 'memory.approvers' },
              { var: 'event.principal.identity' },
            ],
          },
        },
      },
    ],
    [`${STATES}/proposed/on/tick/rows`]: [
      {
        id: 'quorum',
        when: { '>=': [{ len: [{ var: 'memory.approvers' }] }, 2] },
        status: 'ACT',
        reason: 'approved',
        to: 'executing',
        action: { proposal: { var: 'memory.proposal' } },
      },
      {
        id: 'waiting',
        when: true,
        status: 'WAIT',
        reason: 'awaiting_approval',
      },
    ],
  },
};

const NAIVE = {
  id: 'again',
  when: {
    '<=': [{ var: 'inputs.level.value.level' }, { var: 'config.act_at' }],
  },
  status: 'ACT',
  reason: 'limit_reached',
  action: { order_qty: 1 },
};

const AWAITING = {
  id: 'awaiting',
  when: true,
  status: 'WAIT',
  reason: 'awaiting_correction',
};

const REVIEWING = [
  { id: 'in-review', when: true, status: 'WAIT', reason: 'in_review' },
];

/** An approval is taken without the row that turns some away. */
const taking = (id: string): Edit => {
  return withRow({ kind: 'four-eyes', at: 'proposed/on/approve/rows', id });
};

/** A machine that goes round by itself. */
const TURNING: Edit = {
  set: {
    [`${STATES}/idle/on/tick/rows/0/to`]: 'again',
    [`${STATES}/again`]: {
      meaning: 'rests',
      on: {
        tick: {
          needs: [],
          rows: [
            {
              id: 'back',
              when: true,
              status: 'OK',
              reason: 'idle',
              to: 'idle',
            },
          ],
        },
      },
    },
  },
};

/** The clock changes only the memory, back and forth. */
const BLINKING: Edit = {
  set: {
    '/memory/schema/properties/isOn': { type: 'boolean' },
    '/memory/initial/isOn': false,
    [`${STATES}/idle/on/tick/rows/0/set`]: {
      isOn: { '!': [{ var: 'memory.isOn' }] },
    },
  },
};

/** A count too old to be evidence is taken for a reason to order. */
const ACTS_ON_OLD: Edit = {
  set: {
    [`${STATES}/normal/on/tick/rows/0/when`]: {
      '==': [{ var: 'inputs.level.status' }, 'expired'],
    },
    [`${STATES}/normal/on/tick/rows/0/action`]: { order_qty: 1 },
  },
  remove: [
    `${STATES}/normal/on/tick/needs`,
    `${STATES}/normal/on/tick/on_missing`,
  ],
};

/** Asks for what was missing when it was decided, and not for a level. */
const ORDERS_A_QUANTITY: Edit = {
  set: Object.fromEntries(
    ['normal', 'blind', 'review_silent'].map((state) => {
      const missing = [
        { var: 'config.aim_at' },
        { var: 'inputs.level.value.level' },
      ];
      const at = `${STATES}/${state}/on/tick/rows/0/action`;
      return [at, { order_qty: { '-': missing } }];
    })
  ),
};

const NEVER_ORDERS: Edit = {
  set: {
    [`${STATES}/normal/on/tick/rows/0/when`]: false,
    [`${STATES}/blind/on/tick/rows/0`]: AWAITING,
    [`${STATES}/review_silent/on/tick/rows`]: REVIEWING,
  },
};

const ACTS_BLIND: Edit = {
  set: { [`${STATES}/blind/on/tick/rows/0/action`]: { order_qty: 1 } },
  remove: [
    `${STATES}/blind/on/tick/needs`,
    `${STATES}/blind/on/tick/on_missing`,
  ],
};

const NO_WAY_OUT: Edit = {
  remove: [
    `${STATES}/review_overdue/on/settle`,
    `${STATES}/review_overdue/confirm`,
  ],
};

/** The memory takes no text there, so no settle is ever recorded. */
const BAD_SETTLE: Edit = {
  set: {
    [`${STATES}/review/on/settle/rows/0/set`]: {
      approvers: { var: 'event.input.outcome' },
    },
  },
};

const APPROVERS_KEPT: Edit = {
  remove: [`${STATES}/idle/on/propose/rows/0/set/approvers`],
};

const find = <W>(exploring: Exploring<W>) => {
  return () => {
    return explore(exploring).broken?.what;
  };
};

/** The defect, and what is found wrong. */
type Plant = [string, ReturnType<typeof find>, string];

const NOTHING_HAPPENS: World<null> = {
  initial: null,
  moves: () => {
    return [];
  },
};

const inRules: Plant[] = [
  [
    'orders again while one is open',
    find(
      stocked({
        set: { [`${STATES}/correcting/on/tick/rows`]: [NAIVE, AWAITING] },
      })
    ),
    'acts with an action open',
  ],
  [
    'orders a quantity, and what was sold came back',
    find(hastyShelf({ edit: ORDERS_A_QUANTITY })),
    'orders past the target',
  ],
  [
    'orders a quantity, and the last order was still on its way',
    find(hastyShelf({ edit: ORDERS_A_QUANTITY, returns: 0 })),
    'orders past the target',
  ],
  [
    'an order waits with no deadline',
    find(stocked({ remove: [`${STATES}/correcting/timeout`] })),
    'has no way back',
  ],
  [
    'a review of an order has no way out',
    find(stocked(NO_WAY_OUT)),
    'has no way back',
  ],
  [
    'a review of a change has no way out',
    find(fourEyes({ set: { [`${STATES}/review/on/settle/rows`]: REVIEWING } })),
    'has no way back',
  ],
  [
    'a person settles, and it always fails',
    find(fourEyes(BAD_SETTLE)),
    'fails: memory_invalid',
  ],
  ['never orders', find(stocked(NEVER_ORDERS)), 'has no way back'],
  [
    'orders without a count',
    find(stocked(ACTS_BLIND)),
    'acts without evidence',
  ],
  [
    'counts the approval of another proposal',
    find(fourEyes(taking('stale'))),
    'acts without two approvals',
  ],
  [
    'counts the approval of who proposed',
    find(fourEyes(taking('self'))),
    'acts without two approvals',
  ],
  [
    'counts one person twice',
    find(fourEyes(taking('again'))),
    'acts without two approvals',
  ],
  [
    'keeps the approvals of the last proposal',
    find(fourEyes(APPROVERS_KEPT)),
    'acts without two approvals',
  ],
  [
    'wakes itself for ever',
    find({ ...fourEyes(TURNING), world: NOTHING_HAPPENS }),
    'never rests',
  ],
  [
    'blinks for ever',
    find({ ...fourEyes(BLINKING), world: NOTHING_HAPPENS }),
    'never rests',
  ],
  [
    'orders on an old count',
    find(stocked(ACTS_ON_OLD)),
    'acts without evidence',
  ],
];

const inTheRest: Plant[] = [
  [
    'a deadline decides only at a clock',
    find({ ...fourEyes(), decide: deafToDeadlines }),
    'ignores the deadline',
  ],
  [
    'a new state wakes nobody',
    find({ ...stocked(), decide: sleepingAfter('state') }),
    'nobody wakes it',
  ],
  [
    'a new memory wakes nobody',
    find({ ...fourEyes(CLOCK_ACTS), decide: sleepingAfter('memory') }),
    'nobody wakes it',
  ],
  [
    'a person consumes the deadline',
    find({
      ...stocked(),
      world: anyCount([0, 1, 2]),
      defect: 'a_person_consumes_the_deadline',
    }),
    'nobody wakes it',
  ],
  [
    'a reading wakes nobody',
    find({ ...stocked(), defect: 'a_reading_wakes_nobody' }),
    'nobody wakes it',
  ],
  [
    'a withdrawal wakes nobody',
    find({ ...stocked(), defect: 'a_withdrawal_wakes_nobody' }),
    'nobody wakes it',
  ],
  [
    'a release wakes nobody',
    find({ ...stocked(), stops: true, defect: 'a_release_wakes_nobody' }),
    'nobody wakes it',
  ],
  [
    'the executor obeys an old decision',
    find({ ...stocked(), defect: 'the_executor_reads_old_decisions' }),
    'two orders alive',
  ],
  [
    'the executor ignores a stop',
    find({ ...stocked(), stops: true, defect: 'the_executor_ignores_a_stop' }),
    'acts during a stop',
  ],
  [
    'a count from before the settle passes for a new one',
    find({
      ...stocked(),
      world: stockWorld({ ...SHELF, isStampedLate: true }),
    }),
    'two orders alive',
  ],
];

describe('finds a planted defect', () => {
  test.each([...inRules, ...inTheRest])(
    '%s',
    (_, explored, what) => {
      expect(explored()).toBe(what);
    },
    60_000
  );

  test('and tells a shortest path to it', () => {
    const { broken } = explore(stocked(ACTS_BLIND));
    expect(broken).toEqual({
      what: 'acts without evidence',
      path: [
        'clock: no_reading -> blind',
        'a second',
        'clock: limit_reached -> correcting',
      ],
    });
  });

  test('the clock may act on what people counted', () => {
    expect(explore(fourEyes(CLOCK_ACTS)).broken).toBeNull();
  }, 120_000);
});
