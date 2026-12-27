import type { JsonObject, Supervision } from 'src/index';

import { describeKind } from '../explorer/holds';
import { receivable, TURNS } from '../explorer/receivable';
import { type Edit, withRow } from '../explorer/samples';
import {
  at,
  decided,
  inState,
  reading,
  run,
  sent,
  start,
} from '../fixtures/supervision';

const worldOf = (name?: string) => {
  return (edit?: Edit) => {
    return receivable(name ? TURNS[name] : [], name ? 0 : 1, edit);
  };
};

const watching = (id: string, change?: JsonObject): Edit => {
  const rows = 'watching/on/tick/rows';
  return withRow({ kind: 'receivable', at: rows, id, change });
};

const { rows } = receivable([], 0).kind.machine.states.watching.on.tick;

/** What a contact holds, had it no cooldown. */
const held = JSON.parse(
  JSON.stringify(
    rows.find(({ id }) => {
      return id === 'contacted';
    })?.when
  ).replaceAll('{"var":"config.cooldown"}', '-1')
);

const early = { time_add: [{ var: 'inputs.terms.value.due_at' }, -5] };

const TERMS = { amount: 5, currency: 'BRL', due_at: at(-100) };

const STANDING = {
  status: 'OPEN',
  payment_observed: false,
  payment_matched: false,
  disputed: false,
};

const FACTS = [
  ['terms', 'ledger.terms'],
  ['ledger', 'ledger.standing'],
  ['crm', 'crm.contact'],
] as const;

type Said = { terms?: JsonObject; standing?: JsonObject; last_at?: string };

const readingsOf = ({ terms, standing, last_at }: Said, seconds: number) => {
  const values: JsonObject[] = [
    { ...TERMS, ...terms },
    { ...STANDING, ...standing },
    last_at ? { last_at } : {},
  ];
  return FACTS.map(([stream_id, name], index) => {
    const value = values[index];
    const recorded_at = at(seconds);
    return reading({ stream_id, name, subject: 'debt:1', value, recorded_at });
  });
};

const answerTo = (said: Said) => {
  const { kind, config } = receivable([], 0);
  const supervision = start({ kind, config });
  return run({ kind, supervision, readings: readingsOf(said, 1), now: at(1) });
};

describe('a debt is paid, resolved or held', () => {
  describeKind({
    kind: receivable([], 0).kind,
    worlds: {
      'nobody but the collector': worldOf(),
      'a payment': worldOf('pays'),
      'a promise': worldOf('promises'),
      'a dispute': worldOf('disputes'),
      'a discount': worldOf('settles'),
    },
    spare: ['nothing_to_resolve', 'nothing_to_settle', 'unsupported'],
    people: ['resolve', 'settle'],
    defects: [
      [
        'a dispute holds nothing',
        'a dispute',
        watching('disputed'),
        'collects what is disputed',
      ],
      [
        'a promise holds nothing',
        'a promise',
        watching('promised'),
        'collects what is promised',
      ],
      [
        'a contact holds nothing',
        'nobody but the collector',
        watching('contacted', { when: held }),
        'contacts the debtor again too soon',
      ],
      [
        'the contact that a person tells of is not kept',
        'a payment',
        withRow({
          kind: 'receivable',
          at: 'review_action/on/settle/rows',
          id: 'done',
        }),
        'contacts the debtor again too soon',
      ],
      [
        'it collects without looking at the date',
        'nobody but the collector',
        watching('overdue', { when: { '>=': [{ var: 'now' }, early] } }),
        'collects before it is due',
      ],
      [
        'any discount is taken',
        'a discount',
        watching('over-limit'),
        'forgives what nobody allowed',
      ],
      [
        'a payment to match is not seen',
        'a payment',
        watching('unmatched'),
        'leaves a payment unmatched',
      ],
    ],
  });

  test.each<[string, Said, string]>([
    ['terminal', { standing: { status: 'PAID' } }, 'ended'],
    ['terminal', { standing: { status: 'RESOLVED' } }, 'ended'],
    ['status-unsupported', { standing: { status: 'LOST' } }, 'unsupported'],
    ['status-unsupported', { standing: { status: null } }, 'unsupported'],
    ['amount-invalid', { terms: { amount: 0 } }, 'unsupported'],
    ['amount-invalid', { terms: { amount: null } }, 'unsupported'],
    ['currency-invalid', { terms: { currency: '' } }, 'unsupported'],
    ['due-invalid', { terms: { due_at: null } }, 'unsupported'],
    [
      'payment-inconsistent',
      { standing: { payment_matched: true } },
      'unsupported',
    ],
    [
      'payment-inconsistent',
      { standing: { payment_observed: null } },
      'unsupported',
    ],
    ['promise-inconsistent', { standing: { promise: 'x' } }, 'unsupported'],
    [
      'promise-inconsistent',
      { standing: { promise: 'ACTIVE' } },
      'unsupported',
    ],
    ['dispute-inconsistent', { standing: { disputed: null } }, 'unsupported'],
    [
      'dispute-inconsistent',
      { standing: { status: 'DISPUTED' } },
      'unsupported',
    ],
    [
      'payment-unmatched',
      { standing: { payment_observed: true, discount: -1 } },
      'payment_unmatched',
    ],
    [
      'payment-unmatched',
      { standing: { payment_observed: true, discount: 1, disputed: true } },
      'payment_unmatched',
    ],
    ['settlement-invalid', { standing: { discount: -1 } }, 'unsupported'],
    [
      'settlement-proposed',
      { standing: { discount: 1, disputed: true } },
      'settlement_proposed',
    ],
    ['the Authority', { standing: { discount: 2 } }, 'discount_over_limit'],
    [
      'dispute-holds',
      { standing: { disputed: true, promise: 'ACTIVE', promised_at: at(0) } },
      'disputed',
    ],
    [
      'promise-broken',
      { standing: { promise: 'ACTIVE', promised_at: at(0) } },
      'promise_broken',
    ],
    [
      'promise-holds',
      { standing: { promise: 'ACTIVE', promised_at: at(1) } },
      'promised',
    ],
    ['contact-holds', { last_at: at(-2) }, 'contacted'],
    ['overdue', { last_at: at(-3) }, 'overdue'],
    ['overdue', { standing: { promise: 'INACTIVE' } }, 'overdue'],
    ['else', { terms: { due_at: at(1) } }, 'not_due'],
  ])('answers the row %s of the draft: %j', (_, said, reason) => {
    expect(decided(answerTo(said)).reason).toBe(reason);
  });

  test('a value of another type decides nothing', () => {
    const { status, state_to } = decided(answerTo({ terms: { amount: '5' } }));
    expect([status, state_to]).toEqual(['CONTROL_INVALID', 'watching']);
  });

  test('a flag that is no boolean lets nothing be done', () => {
    const standing = { disputed: 'yes', discount: 1 };
    const { action, record } = answerTo({ standing });
    expect([action, record.decision.status]).toEqual([null, 'CONTROL_INVALID']);
  });

  const observed = { payment_observed: true };
  const broken = { promise: 'ACTIVE', promised_at: at(0) };

  test.each<[string, Said, Said]>([
    ['collecting', {}, { last_at: at(1) }],
    [
      'following_up',
      { standing: broken },
      { standing: { ...broken, promised_at: at(9) } },
    ],
    [
      'reconciling',
      { standing: observed },
      { standing: { ...observed, payment_matched: true } },
    ],
    [
      'settling',
      { standing: { discount: 1 } },
      { standing: { status: 'RESOLVED' } },
    ],
  ])('%s ends by the effect it causes alone', (state, cause, effect) => {
    const { kind } = receivable([], 0);
    const { supervision: acted } = answerTo(cause);
    const own = `supervision:sup_1:${acted.generation}`;
    const readingsAs = (said: Said, causation: string | null) => {
      return readingsOf(said, 1).map((each) => {
        return { ...each, stream_seq: 2, causation };
      });
    };
    const tell = (supervision: Supervision, ...said: [Said, string | null]) => {
      const readings = readingsAs(...said);
      return decided(run({ kind, supervision, readings, now: at(1) })).state_to;
    };
    for (const from of [state, 'review_action']) {
      const asked = inState(acted, from);
      expect(tell(asked, cause, own)).toBe(from);
      expect(tell(asked, effect, null)).toBe(from);
      expect(tell(asked, effect, own)).toBe('watching');
    }
    // What the ledger said before a person settles asks for nothing after.
    const { supervision: settled } = run({
      kind,
      supervision: inState(acted, 'review_action'),
      event: sent('settle', { outcome: 'done', note: '' }, 'r'),
      readings: readingsAs(cause, own),
      now: at(1),
    });
    expect(tell(settled, cause, own)).toBe('blind');
  });

  test.each<[string, JsonObject]>([
    ['has no date', { last_at: null }],
    ['is an old one', { last_at: at(-9) }],
  ])('orders one contact in a cooldown, though the CRM %s', (_, value) => {
    const { kind } = receivable([], 0);
    const first = answerTo({});
    expect(first.action).toEqual({ response: 'collect' });
    const said = readingsOf({}, 2).map((each) => {
      return each.name === 'crm.contact'
        ? {
            ...each,
            value,
            causation: `supervision:sup_1:${first.supervision.generation}`,
          }
        : each;
    });
    const tell = (supervision: Supervision, now: string) => {
      return run({ kind, supervision, readings: said, now });
    };
    const cancelled = { outcome: 'cancelled', note: '' };
    const event = sent('settle', cancelled, 'r');
    const review = inState(first.supervision, 'review_action');
    const watching = inState(first.supervision, 'watching');
    expect(tell(first.supervision, at(2)).action).toBeNull();
    expect(decided(tell(watching, at(3))).reason).toBe('contacted');
    const undone = run({
      kind,
      supervision: review,
      event,
      now: at(2),
    }).supervision;
    expect(undone.memory.contacted_at).toBe('');
  });
});
