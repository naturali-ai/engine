import { type Dag, topologicalWaves, upstreamOf } from 'src/lib/dag';

const dag = (sources: Record<string, string[]>): Dag => {
  return {
    keys: Object.keys(sources),
    sourcesOf: (key) => {
      return sources[key] ?? [];
    },
  };
};

describe('topologicalWaves', () => {
  test('levels keep declaration order within a wave', () => {
    expect(
      topologicalWaves(dag({ d: ['b', 'c'], c: ['a'], b: ['a'], a: [] }))
    ).toEqual({ waves: [['a'], ['c', 'b'], ['d']], cycles: [] });
  });

  test('a source that is not a key is no edge', () => {
    expect(topologicalWaves(dag({ a: ['ghost'], b: ['a'] }))).toEqual({
      waves: [['a'], ['b']],
      cycles: [],
    });
  });

  test('a repeated source counts once', () => {
    expect(topologicalWaves(dag({ a: [], b: ['a', 'a'] })).waves).toEqual([
      ['a'],
      ['b'],
    ]);
  });

  test('a repeated key keeps its first declaration', () => {
    expect(
      topologicalWaves({
        keys: ['a', 'b', 'a'],
        sourcesOf: (key) => {
          return key === 'b' ? ['a'] : [];
        },
      }).waves
    ).toEqual([['a'], ['b']]);
  });

  test('names each cycle, leaving what reads it out of every wave', () => {
    expect(
      topologicalWaves(
        dag({ a: [], s: ['s'], x: ['y'], y: ['x', 'a'], z: ['y'] })
      )
    ).toEqual({ waves: [['a']], cycles: [['s'], ['x', 'y']] });
  });

  test('a wave keeps declaration order whichever key it waited for', () => {
    expect(
      topologicalWaves(dag({ a: [], b: [], c: ['b'], d: ['a'] })).waves
    ).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  test('names a cycle that read by one already named', () => {
    expect(
      topologicalWaves(dag({ s: ['t', 'p'], t: ['s'], p: ['q'], q: ['p'] }))
        .cycles
    ).toEqual([
      ['s', 't'],
      ['p', 'q'],
    ]);
  });

  test('names once a self-cycle that reads another, in declaration order', () => {
    expect(topologicalWaves(dag({ a: ['a'], b: ['a', 'b'] })).cycles).toEqual([
      ['a'],
      ['b'],
    ]);
  });

  test('a deep acyclic chain does not exhaust the stack', () => {
    const keys = Array.from({ length: 50_000 }, (_, index) => {
      return `k${index}`;
    });
    const { waves, cycles } = topologicalWaves({
      keys,
      sourcesOf: (key) => {
        const index = Number(key.slice(1));
        return index === 0 ? [] : [`k${index - 1}`];
      },
    });

    expect(waves).toHaveLength(keys.length);
    expect(cycles).toEqual([]);
  });

  test('an empty graph has no waves', () => {
    expect(topologicalWaves(dag({}))).toEqual({ waves: [], cycles: [] });
  });
});

describe('upstreamOf', () => {
  test('a key and everything it reads, transitively', () => {
    expect(
      upstreamOf({ dag: dag({ a: [], b: ['a'], c: ['b'], d: [] }), key: 'c' })
    ).toEqual(new Set(['c', 'b', 'a']));
  });

  test('terminates on a cycle', () => {
    expect(upstreamOf({ dag: dag({ x: ['y'], y: ['x'] }), key: 'x' })).toEqual(
      new Set(['x', 'y'])
    );
  });
});
