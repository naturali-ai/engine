import type { JsonValue } from 'src/index';

import { describeKind } from '../explorer/holds';
import { quorumPublication } from '../explorer/quorum';
import { type Edit, withRow } from '../explorer/samples';

const row = (at: string, id: string, change?: Edit['set']): Edit => {
  return withRow({ kind: 'quorum-publication', at, id, change });
};

const worldOf = (...sources: string[]) => {
  return (edit?: Edit) => {
    return quorumPublication(sources, edit);
  };
};

/** The credentials that spoke are counted, and not their origins. */
const FEW_CREDENTIALS: JsonValue = {
  '<': [
    {
      len: [
        {
          filter: [
            { var: 'inputs.sources.value' },
            { '==': [{ var: 'item.status' }, 'ok'] },
          ],
        },
      ],
    },
    { var: 'config.minimum' },
  ],
};

const kept = JSON.parse(
  JSON.stringify(
    quorumPublication().kind.machine.states.idle.on.tick.rows.find(({ id }) => {
      return id === 'kept';
    })?.when
  )
);

/** No more than one value is said, by as many origins, and whichever it is. */
const ANY_VALUE = JSON.parse(
  JSON.stringify(kept).replace(
    '{"==":[{"var":"item.value.text"},{"var":"memory.published"}]}',
    'true'
  )
);

/** Enough origins say what is published, and others may not. */
const ANY_DISSENT = kept.and[1];

describe('a value is published by its sources', () => {
  describeKind({
    kind: quorumPublication().kind,
    worlds: {
      'three sources of two origins': worldOf('one', 'two', 'three'),
      'two sources of one origin': worldOf('one', 'two'),
      'two origins': worldOf('one', 'three'),
      'a model': worldOf('one', 'model'),
    },
    spare: ['nothing_to_resolve', 'nothing_to_settle'],
    people: ['resolve', 'settle'],
    defects: [
      [
        'two credentials of one origin are two',
        'two sources of one origin',
        row('weighing/on/tick/rows', 'few', { when: FEW_CREDENTIALS }),
        'publishes without a quorum',
      ],
      [
        'what a model infers is a source',
        'a model',
        {
          set: {
            '/roles/source/principal_kind': ['human', 'service', 'agent'],
          },
        },
        'publishes without a quorum',
      ],
      [
        'who disagrees is not heard',
        'two origins',
        row('weighing/on/tick/rows', 'disagreement'),
        'publishes without a quorum',
      ],
      [
        'what lost its quorum is kept',
        'two origins',
        row('idle/on/tick/rows', 'kept', { when: true }),
        'keeps what lost its quorum',
      ],
      [
        'other sources keep what is published',
        'two origins',
        row('idle/on/tick/rows', 'kept', { when: ANY_VALUE }),
        'keeps what lost its quorum',
      ],
      [
        'who disagrees with what is published is not heard',
        'three sources of two origins',
        row('idle/on/tick/rows', 'kept', { when: ANY_DISSENT }),
        'keeps what lost its quorum',
      ],
      [
        'what keeps its sources is asked about',
        'two origins',
        row('idle/on/tick/rows', 'kept'),
        'asks about what its sources still say',
      ],
      [
        'one attempt too many',
        'two origins',
        row('weighing/on/tick/rows', 'exhausted'),
        'an attempt too many',
      ],
      [
        'whatever the catalog holds confirms',
        'two origins',
        withRow({
          kind: 'quorum-publication',
          at: 'publishing/confirm/tick',
          id: 'published',
          change: { when: { '==': [{ var: 'inputs.catalog.status' }, 'ok'] } },
        }),
        'nobody watches what is published',
      ],
      [
        'any review forgets what is published',
        'two origins',
        row('review/on/resolve/rows', 'withdrawn', { when: true }),
        'nobody watches what is published',
      ],
      [
        'a silent publication is given up by the clock',
        'two origins',
        { set: { '/machine/states/publishing/timeout/to': 'idle' } },
        'nobody watches what is published',
      ],
    ],
  });
});
