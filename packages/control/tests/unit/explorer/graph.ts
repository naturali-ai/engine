export type Edge = {
  from: number;
  to: number;
  /** The clock or the time alone, with the world as it is. */
  isStill: boolean;
  /** The clock changed the memory. */
  isChange: boolean;
};

const neighbours = (args: {
  size: number;
  edges: Edge[];
  isReversed: boolean;
}): number[][] => {
  const { size, edges, isReversed } = args;
  const next = Array.from({ length: size }, (): number[] => {
    return [];
  });
  for (const { from, to } of edges) {
    if (isReversed) next[to].push(from);
    else next[from].push(to);
  }
  return next;
};

/** The first node from where no good one can be reached, or -1. */
export const firstStuck = (edges: Edge[], isGood: boolean[]): number => {
  const size = isGood.length;
  const previous = neighbours({ size, edges, isReversed: true });
  const reaches = [...isGood];
  const queue = [...isGood.keys()].filter((node) => {
    return isGood[node];
  });
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    for (const from of previous[node]) {
      if (!reaches[from]) queue.push(from);
      reaches[from] = true;
    }
  }
  return reaches.indexOf(false);
};

/** The nodes in the order in which a walk in depth leaves them. */
const leavingOrder = (next: number[][]): number[] => {
  const isSeen = next.map(() => {
    return false;
  });
  const order: number[] = [];
  for (const root of next.keys()) {
    const path = isSeen[root] ? [] : [{ node: root, at: 0 }];
    isSeen[root] = true;
    for (let top = path.at(-1); top; top = path.at(-1)) {
      const to = next[top.node][top.at];
      top.at += 1;
      if (to === undefined) order.push(path.pop()?.node ?? root);
      else if (!isSeen[to]) {
        isSeen[to] = true;
        path.push({ node: to, at: 0 });
      }
    }
  }
  return order;
};

/** The first node the clock changes again and again in a still world, or -1. */
export const firstRestless = (edges: Edge[], size: number): number => {
  const still = edges.filter(({ isStill }) => {
    return isStill;
  });
  const next = neighbours({ size, edges: still, isReversed: false });
  const previous = neighbours({ size, edges: still, isReversed: true });
  // Two nodes are in one circle when each reaches the other.
  const circle = new Map<number, number>();
  for (const root of leavingOrder(next).reverse()) {
    const queue = [root];
    for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
      if (circle.has(node)) continue;
      circle.set(node, root);
      queue.push(...previous[node]);
    }
  }
  const found = still.find(({ from, to, isChange }) => {
    return isChange && circle.get(from) === circle.get(to);
  });
  return found?.from ?? -1;
};
