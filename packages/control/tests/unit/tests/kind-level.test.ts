import { describeKind } from '../explorer/holds';
import { aCeiling, aFloor } from '../explorer/level';
import { type Edit, withRow } from '../explorer/samples';

const { kind } = aCeiling();

const inNormal = (id: string, change: Edit['set']): Edit => {
  return withRow({ kind: 'level', at: 'normal/on/tick/rows', id, change });
};

const IS_MEASURED = { '==': [{ var: 'inputs.level.status' }, 'ok'] };

describe('a level is kept', () => {
  describeKind({
    kind,
    worlds: { 'a ceiling': aCeiling, 'a floor': aFloor },
    spare: [],
    people: ['adjust', 'resolve', 'settle'],
    isPublished: true,
    defects: [
      [
        'a relapse is not counted',
        'a ceiling',
        withRow({
          kind: 'level',
          at: 'holding/on/tick/rows',
          id: 'relapsed',
          change: { set: {} },
        }),
        'corrects for ever what does not hold',
      ],
      [
        'a gain moves the aim alone',
        'a ceiling',
        inNormal('gained', {
          set: { aim_at: { var: 'inputs.level.value.level' } },
        }),
        'the limits are not in their place',
      ],
      [
        'any level is a gain',
        'a floor',
        inNormal('gained', { when: IS_MEASURED }),
        'keeps what is no gain',
      ],
      [
        'a gain is kept that nobody asked to keep',
        'a ceiling',
        inNormal('gained', {
          when: { '!': [{ var: 'config.keeps_gains' }] },
        }),
        'a gain is lost',
      ],
      [
        'the action asks for what is only good enough',
        'a floor',
        inNormal('reached', { action: { reach: { var: 'memory.back_at' } } }),
        'asks for another level',
      ],
      [
        'any measure says that the level is back',
        'a ceiling',
        withRow({
          kind: 'level',
          at: 'correcting/confirm',
          id: 'back',
          change: { when: IS_MEASURED },
        }),
        'says it is back, and it is not',
      ],
      [
        'a measure after silence is always a reason to act',
        'a floor',
        withRow({ kind: 'level', at: 'blind/confirm', id: 'measured' }),
        'acts, and no limit was reached',
      ],
      [
        'a person may put the limits out of order',
        'a floor',
        {
          set: {
            '/machine/default/adjust/rows/0/when': {
              '==': [{ var: 'event.type' }, 'adjust'],
            },
          },
        },
        'the limits are out of order',
      ],
    ],
  });
});
