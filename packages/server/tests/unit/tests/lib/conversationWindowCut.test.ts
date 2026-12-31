import { cutToWindow } from 'src/lib/conversationWindow';

const conversationOf = (count: number): number[] => {
  return Array.from({ length: count }, (_, index) => {
    return index + 1;
  });
};

const cut = (args: { count: number; max: number | null; caches: boolean }) => {
  return cutToWindow({
    messages: conversationOf(args.count),
    max: args.max,
    caches: args.caches,
  });
};

describe('cutToWindow', () => {
  test.each([true, false])(
    'no limit sends everything (caches: %p)',
    (caches) => {
      expect(cut({ count: 90, max: null, caches })).toEqual(conversationOf(90));
    }
  );

  test('without caching, the most recent messages up to the limit', () => {
    expect(cut({ count: 21, max: 20, caches: false })).toEqual(
      conversationOf(21).slice(1)
    );
  });

  test.each([1, 2, 3, 10, 20, 21, 50])(
    'with caching, a limit of %d drops half of it at a time',
    (max) => {
      const block = Math.max(1, Math.floor(max / 2));
      let start = 1;
      for (let count = 1; count <= max * 4; count++) {
        const sent = cut({ count, max, caches: true });

        expect(sent.length).toBeLessThanOrEqual(max);
        expect(sent.length).toBeGreaterThanOrEqual(
          Math.min(count, max - block + 1)
        );
        expect(sent.at(-1)).toBe(count);
        // The start moves only when one more message would pass the limit.
        const full = count - start + 1 > max;
        expect(sent[0]).toBe(full ? start + block : start);
        start = sent[0];
      }
    }
  );
});
