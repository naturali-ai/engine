import { digest } from 'src/index';

import { explore } from '../explorer/explore';
import type { Decide, Exploring, World } from '../explorer/model';
import {
  type Edit,
  edited,
  fourEyes,
  hastyRestock,
  restock,
  SHELF,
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
  when: { '<': [{ var: 'inputs.level.value.qty' }, { var: 'config.min' }] },
  status: 'ACT',
  reason: 'below_min',
  action: { order_qty: 1 },
};

const AWAITING = {
  id: 'awaiting',
  when: true,
  status: 'WAIT',
  reason: 'awaiting_delivery',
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
        { var: 'config.target' },
        { var: 'inputs.level.value.qty' },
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

/** What is wrong, the steps of the shortest way there, and the last of them. */
const find = <W>(exploring: Exploring<W>) => {
  return () => {
    const { broken } = explore(exploring);
    return [broken?.what, broken?.path.length, broken?.path.at(-1)];
  };
};

type Plant = [
  string,
  ReturnType<typeof find>,
  [string, number, string | undefined],
];

const NOTHING_HAPPENS: World<null> = {
  initial: null,
  moves: () => {
    return [];
  },
};

const inRules: Plant[] = [
  [
    'a deadline ends an order nobody settled',
    find(restock({ set: { [`${STATES}/ordered/timeout/to`]: 'normal' } })),
    ['acts with an action open', 12, 'clock: below_min -> ordered'],
  ],
  [
    'orders again while one is open',
    find(
      restock({
        set: { [`${STATES}/ordered/on/tick/rows`]: [NAIVE, AWAITING] },
      })
    ),
    ['acts with an action open', 8, 'clock: below_min'],
  ],
  [
    'orders a quantity, and what was sold came back',
    find(hastyRestock({ edit: ORDERS_A_QUANTITY })),
    ['orders past the target', 7, 'the action lands'],
  ],
  [
    'orders a quantity, and the last order was still on its way',
    find(hastyRestock({ edit: ORDERS_A_QUANTITY, returns: 0 })),
    ['orders past the target', 15, 'the action lands'],
  ],
  [
    'an order waits with no deadline',
    find(restock({ remove: [`${STATES}/ordered/timeout`] })),
    ['has no way back', 8, 'the action is lost'],
  ],
  [
    'a review of an order has no way out',
    find(restock(NO_WAY_OUT)),
    ['has no way back', 8, 'the action is lost'],
  ],
  [
    'a review of a change has no way out',
    find(fourEyes({ set: { [`${STATES}/review/on/settle/rows`]: REVIEWING } })),
    ['has no way back', 5, 'the effect is never recorded'],
  ],
  [
    'a person settles, and it always fails',
    find(fourEyes(BAD_SETTLE)),
    ['fails: memory_invalid', 8, 'bia settles: memory_invalid'],
  ],
  [
    'never orders',
    find(restock(NEVER_ORDERS)),
    ['has no way back', 2, 'one is sold'],
  ],
  [
    'orders without a count',
    find(restock(ACTS_BLIND)),
    ['acts without evidence', 3, 'clock: below_min -> ordered'],
  ],
  [
    'counts the approval of another proposal',
    find(fourEyes(taking('stale'))),
    [
      'acts without two approvals',
      3,
      'caio approves another: approved -> executing',
    ],
  ],
  [
    'counts the approval of who proposed',
    find(fourEyes(taking('self'))),
    ['acts without two approvals', 3, 'bia approves it: approved -> executing'],
  ],
  [
    'counts one person twice',
    find(fourEyes(taking('again'))),
    ['acts without two approvals', 3, 'bia approves it: approved -> executing'],
  ],
  [
    'keeps the approvals of the last proposal',
    find(fourEyes(APPROVERS_KEPT)),
    [
      'acts without two approvals',
      8,
      'caio approves it: approved -> executing',
    ],
  ],
  [
    'wakes itself for ever',
    find({ ...fourEyes(TURNING), world: NOTHING_HAPPENS }),
    ['never rests', 0, undefined],
  ],
  [
    'blinks for ever',
    find({ ...fourEyes(BLINKING), world: NOTHING_HAPPENS }),
    ['never rests', 0, undefined],
  ],
  [
    'orders on an old count',
    find(restock(ACTS_ON_OLD)),
    ['acts without evidence', 7, 'clock: below_min -> ordered'],
  ],
];

const inTheRest: Plant[] = [
  [
    'a deadline decides only at a clock',
    find({ ...fourEyes(), decide: deafToDeadlines }),
    ['ignores the deadline', 5, 'ana proposes: already_open'],
  ],
  [
    'a new state wakes nobody',
    find({ ...restock(), decide: sleepingAfter('state') }),
    ['nobody wakes it', 4, 'a second'],
  ],
  [
    'a new memory wakes nobody',
    find({ ...fourEyes(CLOCK_ACTS), decide: sleepingAfter('memory') }),
    ['nobody wakes it', 5, 'a second'],
  ],
  [
    'a person consumes the deadline',
    find({
      ...restock(),
      world: anyCount([0, 1, 2]),
      defect: 'a_person_consumes_the_deadline',
    }),
    ['nobody wakes it', 2, 'a second'],
  ],
  [
    'a reading wakes nobody',
    find({ ...restock(), defect: 'a_reading_wakes_nobody' }),
    ['nobody wakes it', 8, 'a second'],
  ],
  [
    'a withdrawal wakes nobody',
    find({ ...restock(), defect: 'a_withdrawal_wakes_nobody' }),
    ['nobody wakes it', 5, 'a second'],
  ],
  [
    'a release wakes nobody',
    find({ ...restock(), stops: true, defect: 'a_release_wakes_nobody' }),
    ['nobody wakes it', 9, 'a second'],
  ],
  [
    'the executor obeys an old decision',
    find({ ...restock(), defect: 'the_executor_reads_old_decisions' }),
    ['two orders alive', 15, 'clock: below_min -> ordered'],
  ],
  [
    'the executor ignores a stop',
    find({ ...restock(), stops: true, defect: 'the_executor_ignores_a_stop' }),
    ['acts during a stop', 8, 'the action starts'],
  ],
  [
    'a count from before the settle passes for a new one',
    find({
      ...restock(),
      world: stockWorld({ ...SHELF, isStampedLate: true }),
    }),
    ['two orders alive', 27, 'clock: below_min -> ordered'],
  ],
];

describe('finds a planted defect', () => {
  test.each([...inRules, ...inTheRest])(
    '%s',
    (_, explored, expected) => {
      expect(explored()).toEqual(expected);
    },
    60_000
  );

  test('the clock may act on what people counted', () => {
    expect(explore(fourEyes(CLOCK_ACTS)).broken).toBeNull();
  }, 120_000);
});
