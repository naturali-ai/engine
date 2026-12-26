import type { JsonObject, Memory } from 'src/index';

import { bind } from '../fixtures/kinds';
import { sent } from '../fixtures/supervision';
import { before } from './canonical';
import { areTwoAlive, byExecutor, type Flying, grounded } from './flight';
import { type Move, NOW, type World } from './model';
import { type Edit, edited } from './samples';

/** What the ledger holds. */
type Debt = {
  status: string;
  payment_observed: boolean;
  payment_matched: boolean;
  promise: string | null;
  promised_at: string | null;
  disputed: boolean;
  discount: number | null;
};

type Owed = Flying & {
  debt: Debt;
  /** What the ledger last told the supervision. */
  told: Debt | null;
  /** Whether it changed since. Two times would not tell, once both are old. */
  hasNews: boolean;
  due_at: string;
  isStated: boolean;
  /** The last contact, whether or not the supervision knows of it. */
  last_at: string | null;
  /** Actions that landed, and that their source has not told yet. */
  landed: { ledger: string; crm: string };
  /** The discount a person last allowed. */
  allowed: number;
  wrong: string | null;
};

const LIMIT = 1;

/** Longer than a contact may wait for its settle, or one forgotten is not seen. */
const COOLDOWN = 3;

const OPEN: Debt = {
  status: 'OPEN',
  payment_observed: false,
  payment_matched: false,
  promise: null,
  promised_at: null,
  disputed: false,
  discount: null,
};

/** So many seconds from now. */
const within = (seconds: number): string => {
  return before(NOW, -seconds);
};

/** What each response does to the debt, when it is carried out. */
const EFFECTS: Record<string, Partial<Debt>> = {
  follow_up: { promise: 'ACTIVE', promised_at: within(2) },
  reconcile: { payment_matched: true },
  settle: { status: 'RESOLVED', discount: null },
};

const land = (owed: Owed, { response, cause }: JsonObject): Owed => {
  const { landed } = owed;
  if (response === 'collect') {
    const crm = String(cause);
    return { ...owed, last_at: NOW, landed: { ...landed, crm } };
  }
  const debt = { ...owed.debt, ...EFFECTS[String(response)] };
  return {
    ...owed,
    debt,
    hasNews: true,
    landed: { ...landed, ledger: String(cause) },
  };
};

/** What may befall a debt: from which, and what is then so. */
type Turn = [label: string, from: Partial<Debt>, to: Partial<Debt>];

const PAID = { payment_observed: true, payment_matched: true };

export const TURNS: Record<string, Turn[]> = {
  pays: [
    ['it is paid', { payment_observed: false }, { payment_observed: true }],
    ['the ledger closes it', { ...PAID, status: 'OPEN' }, { status: 'PAID' }],
  ],
  promises: [
    [
      'the debtor promises',
      { promise: null },
      { promise: 'ACTIVE', promised_at: within(1) },
    ],
  ],
  disputes: [
    [
      'the debtor disputes it',
      { status: 'OPEN' },
      { status: 'DISPUTED', disputed: true },
    ],
    [
      'the dispute ends',
      { status: 'DISPUTED' },
      { status: 'OPEN', disputed: false },
    ],
  ],
  settles: [
    [
      'a discount is proposed',
      { status: 'OPEN', discount: null },
      { discount: 1 },
    ],
    [
      'a large discount is proposed',
      { status: 'OPEN', discount: null },
      { discount: 2 },
    ],
  ],
};

const byDebtor = (owed: Owed, turns: Turn[]): Move<Owed>[] => {
  const { debt } = owed;
  return turns.flatMap(([label, from, to]) => {
    const isSo = Object.entries(from).every(([key, value]) => {
      return debt[key as keyof Debt] === value;
    });
    return isSo
      ? [{ label, world: { ...owed, debt: { ...debt, ...to }, hasNews: true } }]
      : [];
  });
};

/**
 * A source speaks when it has news, or when the supervision lost what it said.
 */
const bySources = (owed: Owed, { state }: Memory): Move<Owed>[] => {
  const { debt, hasNews, due_at, isStated, last_at, landed } = owed;
  const isLost = state === 'blind';
  return [
    ...(isStated
      ? []
      : [
          {
            label: 'the ledger states the terms',
            world: { ...owed, isStated: true },
            observes: {
              stream_id: 'terms',
              name: 'ledger.terms',
              value: { amount: 5, currency: 'BRL', due_at },
            },
          },
        ]),
    ...(isLost || hasNews || landed.ledger !== ''
      ? [
          {
            label: 'the ledger tells how it stands',
            world: {
              ...owed,
              told: debt,
              hasNews: false,
              landed: { ...landed, ledger: '' },
            },
            observes: {
              stream_id: 'ledger',
              name: 'ledger.standing',
              value: debt,
              causation: landed.ledger || null,
            },
          },
        ]
      : []),
    ...(isLost || landed.crm !== ''
      ? [
          {
            label: 'the CRM tells the last contact',
            world: { ...owed, landed: { ...landed, crm: '' } },
            observes: {
              stream_id: 'crm',
              name: 'crm.contact',
              value: { last_at },
              causation: landed.crm || null,
            },
          },
        ]
      : []),
  ];
};

const byOwner = (owed: Owed, { state, response }: Memory): Move<Owed>[] => {
  const note = 'n';
  if (state === 'review') {
    return [0, 2].map((authorize) => {
      return {
        label: `resolves, and allows ${authorize}`,
        world: { ...owed, allowed: authorize },
        sends: sent('resolve', { authorize, note }, 'r'),
      };
    });
  }
  if (state !== 'review_action') return [];
  const { landed, last_at } = owed;
  // Of the other actions, the kind takes any outcome alike.
  const isLost = response === 'collect' && last_at === null;
  const outcome = isLost ? 'cancelled' : 'done';
  return [
    {
      label: `settles as ${outcome}`,
      world: {
        ...owed,
        landed: { ...landed, crm: '', ledger: '' },
      },
      sends: sent('settle', { outcome, note }, 'r'),
    },
  ];
};

const isRecent = (last_at: string | null): boolean => {
  return last_at !== null && last_at >= before(NOW, COOLDOWN);
};

/** What is wrong with contacting the debtor of such a debt. */
const pesteredIn = ({ told, due_at, last_at }: Owed): string | null => {
  if (!told || told.disputed) return 'collects what is disputed';
  if (told.promise === 'ACTIVE') return 'collects what is promised';
  if (due_at >= NOW) return 'collects before it is due';
  return isRecent(last_at) ? 'contacts the debtor again too soon' : null;
};

const misdoneIn = (owed: Owed, action: JsonObject): string | null => {
  const { told, allowed } = owed;
  const { response, discount } = action;
  if (!told || ['PAID', 'RESOLVED'].includes(told.status)) {
    return 'acts on what is closed';
  }
  const isUnmatched = told.payment_observed && !told.payment_matched;
  if (isUnmatched !== (response === 'reconcile')) {
    return 'leaves a payment unmatched';
  }
  const isAllowed = discount === allowed || Number(discount) <= LIMIT;
  const isBroken = String(told.promised_at) < NOW;
  const faults: Record<string, string | null> = {
    collect: pesteredIn(owed),
    settle:
      isAllowed && discount === told.discount
        ? null
        : 'forgives what nobody allowed',
    follow_up: isBroken ? null : 'chases a promise that holds',
  };
  return faults[String(response)] ?? null;
};

const receivableWorld = (turns: Turn[], due: number): World<Owed> => {
  return {
    initial: {
      flying: [],
      debt: OPEN,
      told: null,
      hasNews: true,
      due_at: within(due),
      isStated: false,
      last_at: null,
      landed: { ledger: '', crm: '' },
      allowed: 0,
      wrong: null,
    },
    moves: ({ world, memory, pending }) => {
      const cause = `supervision:sup_1:${memory.open_action}`;
      const action = pending && { ...pending, cause };
      return [
        ...byExecutor({ world, pending: action, land }),
        ...byDebtor(world, turns),
        ...bySources(world, memory),
        ...byOwner(world, memory),
      ];
    },
    follow: ({ world, result: { action } }) => {
      const wrong = action && misdoneIn(world, action);
      const isSpent = action?.response === 'settle';
      return { ...world, allowed: isSpent ? 0 : world.allowed, wrong };
    },
    whenOverdue: grounded,
    broken: ({ world, pending }) => {
      return areTwoAlive(world, pending) ? 'two actions alive' : world.wrong;
    },
  };
};

export const receivable = (turns: Turn[], due: number, edit: Edit = {}) => {
  const ages = { '/inputs/1/max_age': 2, '/inputs/2/max_age': 2 };
  // Where more befalls the debt, the CRM's word stays good and the clock is on time.
  const isBusy = turns.length > 0;
  const ageless = isBusy ? ['/inputs/2/max_age'] : [];
  const remove = [...ageless, ...(edit.remove ?? [])];
  return {
    kind: edited('receivable', { set: { ...ages, ...edit.set }, remove }),
    config: {
      subject: 'debt:1',
      cooldown: COOLDOWN,
      discount_limit: LIMIT,
      max_silence: 1,
      collect_within: isBusy ? 1 : 2,
      follow_up_within: 1,
      reconcile_within: 1,
      settle_within: 1,
      roles: {
        owner: bind('r'),
        ledger: bind('m', 'service'),
        crm: bind('m', 'service'),
        collector: bind('x', 'agent'),
        provisioner: bind('p'),
      },
    },
    world: receivableWorld(turns, due),
    slack: isBusy ? 0 : 1,
  };
};
