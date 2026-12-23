import { sent } from '../fixtures/line';
import { JUST_BEFORE } from './canonical';
import type { Move, World } from './model';

type Stock = {
  stock: number;
  /** Orders on their way. */
  coming: number[];
  /** A count that was taken, and is not recorded yet. */
  counted: { qty: number; observed_at: string } | null;
};

const METER = 'stream_m';

const atWarehouse = (world: Stock): Move<Stock>[] => {
  const { stock, coming } = world;
  return [
    ...(stock > 0
      ? [{ label: 'one is sold', world: { ...world, stock: stock - 1 } }]
      : []),
    ...coming.flatMap((qty, index) => {
      const rest = coming.toSpliced(index, 1);
      return [
        {
          label: `${qty} arrive`,
          world: { ...world, stock: stock + qty, coming: rest },
        },
        { label: `${qty} are lost`, world: { ...world, coming: rest } },
      ];
    }),
  ];
};

const byMeter = (world: Stock, isStampedLate: boolean): Move<Stock>[] => {
  const { stock, counted } = world;
  if (!counted) {
    return [
      {
        label: `counts ${stock}`,
        world: { ...world, counted: { qty: stock, observed_at: JUST_BEFORE } },
      },
      { label: 'the count is withdrawn', withdraws: { stream_id: METER } },
    ];
  }
  const { qty, observed_at } = counted;
  return [
    {
      label: `records ${qty}`,
      world: { ...world, counted: null },
      observes: {
        stream_id: METER,
        value: { qty },
        observed_at: isStampedLate ? JUST_BEFORE : observed_at,
      },
    },
  ];
};

const byReviewer = (world: Stock, state: string): Move<Stock>[] => {
  if (state === 'review_silent') {
    const sends = sent('resolve', { note: '' }, 'r');
    return [{ label: 'resolves', sends }];
  }
  if (state !== 'review_overdue') return [];
  // Whoever settles looks first: what is still coming is cancelled.
  const outcome = world.coming.length > 0 ? 'cancelled' : 'done';
  const sends = sent('settle', { outcome, note: '' }, 'r');
  return [
    { label: `settles as ${outcome}`, world: { ...world, coming: [] }, sends },
  ];
};

/** No shelf at all: any count at any time, and a person whenever they want. */
export const anyCount = (counts: number[]): World<null> => {
  return {
    initial: null,
    moves: () => {
      return [
        ...counts.map((qty) => {
          const observes = { stream_id: METER, value: { qty } };
          return { label: `records ${qty}`, observes };
        }),
        { label: 'the count is withdrawn', withdraws: { stream_id: METER } },
        { label: 'resolves', sends: sent('resolve', { note: '' }, 'r') },
        {
          label: 'settles',
          sends: sent('settle', { outcome: 'done', note: '' }, 'r'),
        },
      ];
    },
  };
};

/** A shelf that sells, and a supplier that delivers late, or never. */
export const stockWorld = (config: {
  restock_level: number;
  target: number;
  /** A planted defect: the time of a count is the time it was recorded. */
  isStampedLate?: boolean;
}): World<Stock> => {
  const { restock_level, target, isStampedLate = false } = config;
  return {
    initial: { stock: target, coming: [], counted: null },
    moves: ({ world, memory, pending }) => {
      const order = Number(pending?.order_qty);
      const coming = [...world.coming, order];
      return [
        ...atWarehouse(world),
        ...byMeter(world, isStampedLate),
        ...(pending
          ? [
              {
                label: `orders ${order}`,
                world: { ...world, coming },
                executes: true as const,
              },
            ]
          : []),
        ...byReviewer(world, memory.state),
      ];
    },
    broken: ({ world, pending }) => {
      if (world.stock > target) return 'more stock than the target';
      const alive = world.coming.length + (pending ? 1 : 0);
      return alive > 1 ? 'two orders alive' : null;
    },
    isGood: ({ stock }) => {
      return stock >= restock_level;
    },
  };
};
