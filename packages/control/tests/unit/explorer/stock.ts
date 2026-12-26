import type { JsonObject } from 'src/index';

import { sent } from '../fixtures/supervision';
import { byExecutor, type Flying, grounded } from './flight';
import { JUST_BEFORE, type Move, type World } from './model';

type Stock = Flying & {
  stock: number;
  /** Orders on their way. */
  coming: number[];
  /** A count that was taken, and is not recorded yet. */
  counted: { qty: number; observed_at: string } | null;
  /** Whether the last count recorded stands. */
  isTold: boolean;
};

const METER = 'stream_m';

const sum = (all: number[]): number => {
  return all.reduce((total, one) => {
    return total + one;
  }, 0);
};

const bySupplier = <W extends Stock>(world: W): Move<W>[] => {
  const { stock, coming } = world;
  return coming.flatMap((qty, index) => {
    const rest = coming.toSpliced(index, 1);
    return [
      {
        label: `${qty} arrive`,
        world: { ...world, stock: stock + qty, coming: rest },
      },
      { label: `${qty} are lost`, world: { ...world, coming: rest } },
    ];
  });
};

const atWarehouse = <W extends Stock>(world: W): Move<W>[] => {
  const sold = { ...world, stock: world.stock - 1 };
  return [
    ...(world.stock > 0 ? [{ label: 'one is sold', world: sold }] : []),
    ...bySupplier(world),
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
      ...(world.isTold
        ? [
            {
              label: 'the count is withdrawn',
              world: { ...world, isTold: false },
              withdraws: { stream_id: METER },
            },
          ]
        : []),
    ];
  }
  const { qty, observed_at } = counted;
  return [
    {
      label: `records ${qty}`,
      world: { ...world, counted: null, isTold: true },
      observes: {
        stream_id: METER,
        name: 'stock.level',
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

/** Orders what is missing, by what is there and what is on its way. */
const order = (world: Stock, action: JsonObject): Stock => {
  const { stock, coming } = world;
  const position = sum([stock, ...coming]);
  // A planted defect asks for a quantity, whatever there is by now.
  const qty = Number(action.order_qty ?? Number(action.order_up_to) - position);
  return qty > 0 ? { ...world, coming: [...coming, qty] } : world;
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
    initial: {
      stock: target,
      coming: [],
      counted: null,
      isTold: false,
      flying: [],
    },
    moves: ({ world, memory, pending }) => {
      return [
        ...atWarehouse(world),
        ...byMeter(world, isStampedLate),
        ...byExecutor({ world, pending, land: order }),
        ...byReviewer(world, memory.state),
      ];
    },
    whenOverdue: grounded,
    broken: ({ world, pending }) => {
      const { stock, coming, flying } = world;
      if (stock > target) return 'more stock than the target';
      const alive = coming.length + flying.length + (pending ? 1 : 0);
      return alive > 1 ? 'two orders alive' : null;
    },
    isGood: ({ stock }) => {
      return stock >= restock_level;
    },
  };
};

type Hasty = Stock & { returns: number; isOver: boolean };

/**
 * A shelf whose reviewer says that an order is done without a look, and where
 * what was sold may come back. Orders may meet: none goes past the target.
 */
export const hastyWorld = (config: {
  restock_level: number;
  target: number;
  returns: number;
}): World<Hasty> => {
  const { restock_level, target } = config;
  const initial = { ...stockWorld(config).initial, stock: restock_level };
  return {
    initial: { ...initial, returns: config.returns, isOver: false },
    moves: ({ world, memory, pending }) => {
      const { stock, returns } = world;
      const back = { ...world, stock: stock + 1, returns: returns - 1 };
      const note = '';
      return [
        ...(returns > 0 ? [{ label: 'one comes back', world: back }] : []),
        ...atWarehouse(world),
        {
          label: `records ${stock}`,
          observes: { stream_id: METER, value: { qty: stock } },
        },
        ...byExecutor({
          world,
          pending,
          land: (before, action) => {
            const next = { ...before, ...order(before, action) };
            const isMore = next.coming.length > before.coming.length;
            const isOver = isMore && sum([next.stock, ...next.coming]) > target;
            return { ...next, isOver };
          },
        }),
        ...(memory.state === 'review_silent'
          ? [{ label: 'resolves', sends: sent('resolve', { note }, 'r') }]
          : []),
        ...(memory.state === 'review_overdue'
          ? [
              {
                label: 'settles',
                sends: sent('settle', { outcome: 'done', note }, 'r'),
              },
            ]
          : []),
      ];
    },
    whenOverdue: grounded,
    broken: ({ world }) => {
      return world.isOver ? 'orders past the target' : null;
    },
  };
};
