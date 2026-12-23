import type { JsonValue } from 'src/index';

import { before } from '../explorer/canonical';
import { explore } from '../explorer/explore';
import { walkBoth } from '../explorer/lockstep';
import { NOW } from '../explorer/model';
import { receivable, TURNS } from '../explorer/receivable';

const ROWS = '/machine/states/watching/on/tick/rows';

const DUE = { var: 'inputs.terms.value.due_at' };

const LAST = { var: 'inputs.contact.value.last_at' };

const TIME = { var: 'now' };

const overdue = (when: JsonValue) => {
  return { [`${ROWS}/9/when`]: when };
};

describe('the explorer and the times of a domain', () => {
  test.each<[string, Record<string, JsonValue>]>([
    ['compared with another', overdue({ '<': [LAST, DUE] })],
    ['compared with a text', overdue({ '==': [LAST, 'x'] })],
    ['kept', { [`${ROWS}/9/set/contacted_at`]: DUE }],
    ['sent out', { [`${ROWS}/9/action/since`]: DUE }],
    ['kept with others', { [`${ROWS}/9/set/contacted_at`]: 'x' }],
    ['the present, sent out', { [`${ROWS}/9/action/since`]: TIME }],
    [
      'moved by a reading',
      overdue({
        '<': [{ time_add: [DUE, { var: 'inputs.terms.value.amount' }] }, TIME],
      }),
    ],
    [
      'moved, and compared with another',
      overdue({ '<': [{ time_add: [DUE, 1] }, LAST] }),
    ],
  ])('takes no kind where one is %s', (_, set) => {
    expect(() => {
      return explore(receivable([], 0, { set }));
    }).toThrow('what it does with a time');
  });

  test('takes no reading of a time that the kind does not know for one', () => {
    const { world, ...exploring } = receivable([], 0);
    const moves = () => {
      const value = { currency: NOW };
      const observes = { stream_id: 'terms', name: 'ledger.terms', value };
      return [{ label: 'records', observes }];
    };
    expect(() => {
      return explore({ ...exploring, world: { ...world, moves } });
    }).toThrow('a reading of a time');
  });

  test('a world of two times of its own offers the same, however old', () => {
    walkBoth(receivable(TURNS.promises, 0), 209_458);
  }, 60_000);

  test('takes no reading of a time that an input lists', () => {
    const exploring = receivable([], 0, {
      set: { '/inputs/4/pick': 'all' },
    });
    expect(() => {
      return explore(exploring);
    }).toThrow('cannot reduce');
  });

  test('takes no world that keeps one under another name', () => {
    const { world, ...exploring } = receivable([], 0);
    const initial = { ...world.initial, wrong: null, since: '' };
    const moves = () => {
      const since = before(NOW, 1);
      return [{ label: 'waits', world: { ...initial, since } }];
    };
    expect(() => {
      return explore({ ...exploring, world: { ...world, initial, moves } });
    }).toThrow('a time as since');
  });

  test.each([1, 2, 3, 4, 5, 6])(
    'reduces them without changing an answer, however long they count (%i)',
    (seed) => {
      const exploring = receivable([], 3);
      const config = { ...exploring.config, cooldown: 9 };
      walkBoth({ ...exploring, config }, seed);
      walkBoth(receivable(Object.values(TURNS).flat(), 1), seed);
    },
    60_000
  );
});
