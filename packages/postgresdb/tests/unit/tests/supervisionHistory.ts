export const START = '2026-01-01T00:00:00.000Z';

export const later = (seconds: number): string => {
  return new Date(Date.parse(START) + seconds * 1000).toISOString();
};

export type Row = Partial<{
  generation: number;
  recordGeneration: number;
  evaluator: string | null;
  prev: string;
  at: string;
  type: string;
  eventId: string | null;
  idCommitment: string | null;
  status: string;
  meaning: string;
  effect: string;
  from: string;
  to: string;
  wakeAt: string | null;
  acts: boolean;
  actionUntil: string;
  projectId: number;
  supervisionId: string;
  memory: object;
  seen: Record<string, number>;
}>;

export const IDLE = {
  state: 'idle',
  entered_at: START,
  open_action: 0,
  count: 1,
};
const ORDERED = { ...IDLE, state: 'ordered', entered_at: later(2) };
const REVIEW = { ...ORDERED, state: 'review', entered_at: later(14) };
const AGAIN = { ...ORDERED, entered_at: later(15), open_action: 13 };

export const AT_REST = {
  generation: 0,
  head: 'genesis',
  memory: IDLE,
  lastEvaluatedAt: START,
  status: null,
  changedGeneration: 0,
  lastActionGeneration: null,
  lastSettleGeneration: null,
  actionUntil: null,
  reviewGeneration: null,
  stuckGeneration: null,
  held: false,
  nextWakeAt: START,
  seenByClock: {},
  seenCount: 0,
  closedAt: null,
};

/**
 * Each record of one supervision, and what it changes in the row besides
 * `generation`, `head` and `lastEvaluatedAt`. All are records the core can
 * write, and together they take every branch of the fold.
 */
export const FROZEN: [Row, object][] = [
  [
    {
      wakeAt: later(100),
      seen: { a: 1 },
      memory: { count: 1, open_action: 0, entered_at: START, state: 'idle' },
    },
    {
      status: 'IDLE',
      nextWakeAt: later(100),
      seenByClock: { a: 1 },
      seenCount: 1,
    },
  ],
  [
    {
      status: 'ACT',
      effect: 'acts',
      acts: true,
      actionUntil: later(50),
      to: 'ordered',
      memory: { ...ORDERED, open_action: 2 },
      wakeAt: later(50),
      seen: { a: 1, b: 4 },
    },
    {
      status: 'ACT',
      memory: { ...ORDERED, open_action: 2 },
      changedGeneration: 2,
      lastActionGeneration: 2,
      actionUntil: later(50),
      nextWakeAt: later(50),
      seenByClock: { a: 1, b: 4 },
      seenCount: 2,
    },
  ],
  [
    {
      eventId: 'note',
      at: later(2),
      status: 'NOTED',
      memory: { ...ORDERED, open_action: 2, count: 2 },
      wakeAt: later(60),
      seen: { a: 9 },
    },
    {
      status: 'NOTED',
      memory: { ...ORDERED, open_action: 2, count: 2 },
      changedGeneration: 3,
    },
  ],
  [
    { eventId: 'held', status: 'HELD', wakeAt: later(40) },
    { status: 'HELD', nextWakeAt: later(40) },
  ],
  [
    { status: 'LOOK', meaning: 'calls' },
    {
      status: 'LOOK',
      reviewGeneration: 5,
      nextWakeAt: null,
      seenByClock: {},
      seenCount: 0,
    },
  ],
  [
    { status: 'HELD', wakeAt: later(70) },
    {
      status: 'HELD',
      held: true,
      stuckGeneration: 6,
      nextWakeAt: later(70),
    },
  ],
  [{ status: 'HELD', wakeAt: later(70) }, {}],
  [
    { eventId: 'failed', status: 'CONTROL_INVALID' },
    { status: 'CONTROL_INVALID' },
  ],
  [
    { status: 'CONTROL_INVALID', wakeAt: later(80) },
    { held: false, stuckGeneration: 9, nextWakeAt: later(80) },
  ],
  [{ status: 'CONTROL_INVALID', wakeAt: later(80) }, {}],
  [
    { status: 'LOOK', meaning: 'calls', wakeAt: later(80) },
    { status: 'LOOK', reviewGeneration: 11, stuckGeneration: null },
  ],
  [
    {
      eventId: 'settle',
      status: 'SETTLED',
      meaning: 'answers',
      effect: 'settles',
      memory: { ...ORDERED, count: 2 },
    },
    {
      status: 'SETTLED',
      memory: { ...ORDERED, count: 2 },
      changedGeneration: 12,
      lastSettleGeneration: 12,
      actionUntil: null,
      reviewGeneration: null,
    },
  ],
  [
    {
      eventId: 'order',
      status: 'ACT',
      effect: 'acts',
      acts: true,
      actionUntil: later(90),
      memory: { ...ORDERED, open_action: 13 },
    },
    {
      status: 'ACT',
      memory: { ...ORDERED, open_action: 13 },
      changedGeneration: 13,
      lastActionGeneration: 13,
      actionUntil: later(90),
    },
  ],
  [
    {
      status: 'LATE',
      meaning: 'calls',
      from: 'ordered',
      to: 'review',
      memory: { ...REVIEW, open_action: 13 },
    },
    {
      status: 'LATE',
      memory: { ...REVIEW, open_action: 13 },
      changedGeneration: 14,
      actionUntil: null,
      reviewGeneration: 14,
      nextWakeAt: null,
    },
  ],
  [
    { status: 'WAIT', from: 'review', to: 'ordered', memory: AGAIN },
    {
      status: 'WAIT',
      memory: AGAIN,
      changedGeneration: 15,
      reviewGeneration: null,
    },
  ],
  [
    { status: 'LOOK', meaning: 'calls' },
    { status: 'LOOK', reviewGeneration: 16 },
  ],
  [
    { status: 'HELD', wakeAt: later(95) },
    {
      status: 'HELD',
      held: true,
      stuckGeneration: 17,
      nextWakeAt: later(95),
    },
  ],
  [
    { eventId: 'end', type: 'close', status: 'CLOSED', meaning: 'answers' },
    {
      status: 'CLOSED',
      reviewGeneration: null,
      stuckGeneration: null,
      closedAt: later(18),
    },
  ],
];
