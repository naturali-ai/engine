import {
  audit,
  type AuditEntry,
  type AuditHeader,
  canonicalJson,
  CanonicalJsonError,
  commitObservation,
  commitPrincipal,
  type JsonObject,
  type JsonValue,
  type Supervision,
} from 'src/index';

import { ALTERED, DENIED, OTHER } from '../fixtures/alterations';
import { corrected, historyOf, rechain } from '../fixtures/history';
import {
  accepted,
  change,
  FOUR_EYES_CONFIG,
  LEVEL_CONFIG,
} from '../fixtures/kinds';
import {
  at,
  fourEyes,
  level,
  levelKind,
  reading,
  SALTS,
  sent,
  tick,
  withdrawal,
} from '../fixtures/supervision';

const VERIFIED = { verified: true, diverged: null, unverifiable: [] };

/**
 * The verdict on the supervision after somebody touched what the host exported.
 */
const auditAfter = (
  touch: (entries: AuditEntry[], header: AuditHeader) => void
) => {
  const { header, entries } = corrected();
  touch(entries, header);
  return audit({ header, entries });
};

/**
 * One approves, the supervision acts, and the meter sees the effect of that
 * action.
 */
const approved = () => {
  const effect = reading({
    recorded_at: at(3),
    name: 'change.applied',
    subject: 'repo:1',
    causation: 'supervision:sup_1:2',
  });
  return historyOf({
    kind: fourEyes,
    config: { ...FOUR_EYES_CONFIG, n: 1 },
    moves: [
      { now: at(1), event: sent('propose', { change: 'a' }, 'ana') },
      { now: at(2), event: sent('approve', { proposal: 1 }, 'bia') },
      { now: at(4), readings: [effect] },
    ],
  });
};

describe('audit', () => {
  test('redoes a reading whose value its input does not declare', async () => {
    const { header, entries } = historyOf({
      kind: levelKind,
      config: LEVEL_CONFIG,
      moves: [{ now: at(2), readings: [{ ...level(1, 9), value: 'nine' }] }],
    });
    expect(entries[0].record.inputs[0]).toMatchObject({
      status: 'invalid',
      chosen: ['obs_1'],
    });
    expect(await audit({ header, entries })).toEqual(VERIFIED);
  });

  test('redoes every decision of a supervision', async () => {
    const { header, entries } = corrected();
    expect(
      entries.map(({ record }) => {
        return record.decision.status;
      })
    ).toEqual([
      'ACT',
      'OK',
      'WAIT',
      'ACT',
      'REVIEW',
      'OK',
      'WAIT',
      'HELD',
      'CLOSED',
    ]);
    expect(await audit({ header, entries })).toEqual(VERIFIED);
  });

  test('takes a supervision with no record, and its genesis as the head', async () => {
    const { header } = historyOf({
      kind: levelKind,
      config: LEVEL_CONFIG,
      moves: [],
    });
    expect(await audit({ header, entries: [] })).toEqual(VERIFIED);
    header.created_at = at(1);
    expect((await audit({ header, entries: [] })).diverged).toEqual({
      at: 1,
      reason: 'head',
    });
  });

  test('redoes failures, readings of the future and lists', async () => {
    const lettingText = change({
      kind: 'level',
      set: {
        '/inputs/0/value/properties/level': { type: ['number', 'string'] },
      },
    });
    const failing = historyOf({
      kind: accepted(lettingText),
      config: LEVEL_CONFIG,
      moves: [
        { now: at(10), readings: [{ ...level(9, 1), value: { level: 'x' } }] },
        { now: at(20), readings: [level(25, 1, 2)] },
        {
          now: at(26),
          readings: [{ ...level(25, 1, 2), withdrawn_by: withdrawal(3) }],
        },
      ],
    });
    expect(failing.entries[0].record.decision.status).toBe('CONTROL_INVALID');
    expect(await audit(failing)).toEqual(VERIFIED);
    const voted = approved();
    expect(await audit(voted)).toEqual(VERIFIED);
  });

  test.each([
    ['action', { status: 'ACT', to: 'correcting' }],
    ['set', { status: 'OK' }],
  ])(
    'redoes a history by the same kind with its %s in another order',
    async (map, outcome) => {
      const readings = Array.from({ length: 65 }, (_, index) => {
        const id = String(index);
        return { ...level(9, 2), observation_id: id, stream_id: id };
      });
      // Each fails for a reason of its own, which tells the one read first.
      const crowded = { B: { var: 'inputs.level.value.level' } };
      const mistyped = { a: { '+': [{ var: 'config.subject' }, 1] } };
      const historyWith = (entries: JsonObject) => {
        const tick = '/machine/states/normal/on/tick';
        const set = {
          '/memory/schema/properties/B': { type: 'number' },
          '/memory/schema/properties/a': { type: 'number' },
          '/memory/initial/B': 0,
          '/memory/initial/a': 0,
          [tick]: {
            needs: [],
            rows: [
              {
                id: 'both',
                when: true,
                reason: 'limit_reached',
                ...outcome,
                [map]: entries,
              },
            ],
          },
        };
        return historyOf({
          kind: accepted(change({ kind: 'level', set })),
          config: LEVEL_CONFIG,
          moves: [{ now: at(10), readings }],
        });
      };
      const one = historyWith({ ...crowded, ...mistyped });
      const other = historyWith({ ...mistyped, ...crowded });
      for (const { entries } of [one, other]) {
        expect(entries[0].record.decision).toMatchObject({
          status: 'CONTROL_INVALID',
          reason: 'candidates_exceeded',
          rule_id: 'both',
        });
      }
      const { header } = one;
      expect(other.header.head).toBe(header.head);
      expect(await audit({ header, entries: other.entries })).toEqual(VERIFIED);
      expect(
        await audit({ header: other.header, entries: one.entries })
      ).toEqual(VERIFIED);
    }
  );

  test.each(ALTERED)('finds %s', async (_, touch, generation, reason) => {
    expect(await auditAfter(touch)).toEqual({
      verified: false,
      diverged: { at: generation, reason },
      unverifiable: [],
    });
  });

  test.each<[string, (e: AuditEntry[]) => void, number, string]>([
    [
      'a status',
      (e) => {
        e[3].record.decision.status = 'OK';
      },
      4,
      'decision',
    ],
    [
      'a meaning',
      (e) => {
        e[3].record.decision.meaning = 'calls';
      },
      4,
      'decision',
    ],
    [
      'an effect',
      (e) => {
        e[3].record.decision.effect = 'keeps';
      },
      4,
      'decision',
    ],
    [
      'a time to wake',
      (e) => {
        e[3].record.decision.wake_at = at(99);
      },
      4,
      'decision',
    ],
    [
      'the reading it chose',
      (e) => {
        e[3].record.inputs[0].chosen = [];
      },
      4,
      'decision',
    ],
    [
      'the memory it left',
      (e) => {
        e[3].record.memory_commitment = OTHER;
        delete e[3].content.memory;
      },
      4,
      'memory',
    ],
    [
      'the nature of the sender',
      (e) => {
        e[5].record.principal.kind = 'agent';
      },
      6,
      'input',
    ],
    [
      'the version of the kind',
      (e) => {
        e[3].record.versions.kind.version = 7;
      },
      4,
      'record',
    ],
    [
      'a field the core does not write',
      (e) => {
        Object.assign(e[3].record, { note: 'x' });
      },
      4,
      'record',
    ],
    [
      'the time of the decision',
      (e) => {
        e[3].record.evaluated_at = 'yesterday';
      },
      4,
      'record',
    ],
    [
      'the stop that held an action',
      (e) => {
        e[7].record.stop = null;
      },
      8,
      'decision',
    ],
    [
      'a sequence seen, which later readings count from',
      (e) => {
        e[5].record.seen = { stream_m: 9 };
      },
      8,
      'input',
    ],
  ])(
    'finds %s, with every digest written again',
    async (_, touch, generation, reason) => {
      const verdict = await auditAfter((entries, header) => {
        touch(entries);
        rechain(entries, header);
      });
      expect(verdict.diverged).toEqual({ at: generation, reason });
    }
  );

  test('finds an event from who holds no role', async () => {
    const verdict = await auditAfter((e, h) => {
      const { principal } = sent('close', null, 'r');
      const { record, content } = e[8];
      content.principal = principal;
      record.principal.commitment = commitPrincipal({
        principal,
        salt: SALTS.principal,
      });
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: 9, reason: 'sender' });
  });

  test('finds a record after the supervision was closed', async () => {
    const history = historyOf({
      kind: levelKind,
      config: LEVEL_CONFIG,
      moves: [
        { now: at(1), event: sent('close', null, 'p') },
        { now: at(2), forged: { closed: false } },
      ],
    });
    expect((await audit(history)).diverged).toEqual({
      at: 2,
      reason: 'sequence',
    });
  });

  test('an erased person leaves the chain whole and the nature known', async () => {
    const { header, entries } = corrected();
    delete entries[5].content.principal;
    delete entries[5].salts.principal;
    expect(await audit({ header, entries })).toEqual({
      verified: false,
      diverged: null,
      unverifiable: [6],
    });
    expect(entries[5].record.principal.kind).toBe('human');
  });

  test('goes on from the next memory it can trust', async () => {
    expect(
      await auditAfter((e) => {
        delete e[3].content.memory;
        delete e[3].salts.memory;
      })
    ).toEqual({ verified: false, diverged: null, unverifiable: [4, 5] });
    expect(
      await auditAfter((e) => {
        delete e[0].observations[0].body;
        delete e[3].observations[0].salt;
        e[5].observations = [];
      })
    ).toEqual({ verified: false, diverged: null, unverifiable: [1, 4, 6] });
  });

  test('counts from an action it could not redo', async () => {
    const { header, entries } = approved();
    expect(entries[2].record.decision.reason).toBe('executed');
    delete entries[1].content.principal;
    expect(await audit({ header, entries })).toEqual({
      verified: false,
      diverged: null,
      unverifiable: [2],
    });
  });

  test.each<[string, number[], number]>([
    ['before the supervision was opened', [-1], 1],
    ['before the last record', [10, 20, 19], 3],
  ])('finds a decision taken %s', async (_, seconds, generation) => {
    const forged = () => {
      return historyOf({
        kind: levelKind,
        config: LEVEL_CONFIG,
        moves: seconds.map((second) => {
          return { now: at(second), forged: { evaluated_at: at(-9) } };
        }),
      });
    };
    const diverged = { at: generation, reason: 'sequence' };
    expect((await audit(forged())).diverged).toEqual(diverged);
    const erased = forged();
    for (const { content } of erased.entries) delete content.principal;
    expect((await audit(erased)).diverged).toEqual(diverged);
  });

  test('takes two decisions of one instant', async () => {
    const history = historyOf({
      kind: levelKind,
      config: LEVEL_CONFIG,
      moves: [{ now: at(0) }, { now: at(0) }],
    });
    expect(await audit(history)).toEqual(VERIFIED);
  });

  test('finds evidence from after what was seen of its stream', async () => {
    const verdict = await auditAfter((e, h) => {
      e[3].record.seen = { stream_m: 3 };
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: 4, reason: 'record' });
  });

  test('goes on from a close it could not redo', async () => {
    expect(
      await auditAfter((e) => {
        delete e[8].content.principal;
      })
    ).toEqual({ verified: false, diverged: null, unverifiable: [9] });
  });

  test('finds an action the record hides, with no salt for it', async () => {
    const verdict = await auditAfter((e, h) => {
      e[3].record.decision.action_commitment = null;
      e[3].content.action = null;
      delete e[3].salts.action;
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: 4, reason: 'decision' });
  });

  test('an observation commits to what it withdraws', () => {
    const [{ body }] = corrected().entries[0].observations;
    if (!body) throw new Error('the history has no reading');
    const salt = new Uint8Array(16);
    expect(commitObservation({ body, salt })).not.toBe(
      commitObservation({ body: { ...body, withdraws: 'obs_0' }, salt })
    );
  });

  test('redoes the longest record that a step writes', async () => {
    const historyWith = (cause: string) => {
      const moves = [{ now: at(1), event: { ...tick, cause } }];
      return historyOf({ kind: levelKind, config: LEVEL_CONFIG, moves });
    };
    const { digest: _, ...body } = historyWith('').entries[0].record;
    const room = 2 ** 20 - canonicalJson(body).length;
    expect(await audit(historyWith('x'.repeat(room)))).toEqual(VERIFIED);
    expect(() => {
      return historyWith('x'.repeat(room + 1));
    }).toThrow(CanonicalJsonError);
  });

  type Said = AuditEntry['record']['decision'];

  test.each<[string, Partial<Said>]>([
    ['another end of the action', { action_until: at(9999) }],
    ['that it acted', { effect: 'keeps', action_until: null }],
  ])('an erased sender does not hide %s', async (_, forged) => {
    const verdict = await auditAfter((e, h) => {
      delete e[3].content.principal;
      Object.assign(e[3].record.decision, forged);
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: 4, reason: 'record' });
  });

  test('needs no memory where it can redo it', async () => {
    const { header, entries } = corrected();
    for (const { content } of entries) delete content.memory;
    expect(await audit({ header, entries })).toEqual(VERIFIED);
  });

  test('what an erased generation still shows must match', async () => {
    const verdict = await auditAfter((e) => {
      delete e[5].content.principal;
      e[5].content.input = { outcome: 'cancelled', note: 'x' };
    });
    expect(verdict.diverged).toEqual({ at: 6, reason: 'input' });
  });

  test('a copy of an evidence never stands for it', async () => {
    const verdict = await auditAfter((e) => {
      const [honest] = e[1].observations;
      const { body } = honest;
      if (!body) return;
      const forged = { ...honest, body: { ...body, value: { level: 19 } } };
      e[1].observations = [forged, honest];
    });
    expect(verdict.diverged).toEqual({ at: 2, reason: 'record' });
  });

  test('an evidence nobody named is no part of the record', async () => {
    const verdict = await auditAfter((e) => {
      e[3].observations[0].observation_id = 'obs_9';
    });
    expect(verdict.diverged).toEqual({ at: 4, reason: 'record' });
  });

  type Stored = AuditEntry['observations'][number];

  test.each<[string, (stored: Stored) => void]>([
    [
      'a value, with who observed it erased',
      (stored) => {
        if (stored.body) stored.body.value = { level: 2 };
        delete stored.observer;
      },
    ],
    [
      'a value, with the salt of who observed it erased',
      (stored) => {
        if (stored.body) stored.body.value = { level: 2 };
        delete stored.observer_salt;
      },
    ],
    [
      'an id, with the salt of the body erased',
      (stored) => {
        if (stored.body) stored.body.observation_id = 'obs_9';
        delete stored.salt;
      },
    ],
    [
      'a place in the stream, with the salt of the body erased',
      (stored) => {
        if (stored.body) stored.body.stream_seq = 9;
        delete stored.salt;
      },
    ],
    [
      'who observed it, with the body erased',
      (stored) => {
        if (stored.observer) stored.observer.id = 'other';
        delete stored.body;
      },
    ],
    [
      'the nature of who observed it, with the salt erased',
      (stored) => {
        if (stored.observer) stored.observer.kind = 'human';
        delete stored.observer_salt;
      },
    ],
  ])('an erasure does not hide %s', async (_, touch) => {
    const verdict = await auditAfter((e) => {
      touch(e[3].observations[0]);
    });
    expect(verdict.diverged).toEqual({ at: 4, reason: 'input' });
  });

  test.each(['salt', 'observer', 'observer_salt'] as const)(
    'an evidence with no %s cannot be redone',
    async (key) => {
      expect(
        await auditAfter((e) => {
          delete e[3].observations[0][key];
        })
      ).toEqual({ verified: false, diverged: null, unverifiable: [4] });
    }
  );

  test.each<[string, (e: AuditEntry[]) => void]>([
    [
      'an action the record took is no action',
      (e) => {
        e[3].content.action = null;
        delete e[3].salts.action;
      },
    ],
    [
      'an event somebody sent has no id',
      (e) => {
        e[3].content.event_id = 'x';
        delete e[3].salts.event_id;
      },
    ],
  ])('a null is a content: %s', async (_, touch) => {
    const verdict = await auditAfter(touch);
    expect(verdict.diverged).toEqual({ at: 4, reason: 'input' });
  });

  test.each<[string, (e: AuditEntry) => void]>([
    [
      'a stop that is no stop',
      ({ record }) => {
        Object.assign(record, { stop: false });
      },
    ],
    [
      'a sequence that is no number',
      ({ record }) => {
        Object.assign(record, { seen: { stream_m: '4' } });
      },
    ],
    [
      'a sequence below zero',
      ({ record }) => {
        record.seen = { stream_m: -1 };
      },
    ],
    [
      'a sequence between two',
      ({ record }) => {
        record.seen = { stream_m: 4.5 };
      },
    ],
    [
      'a type of event in a list',
      ({ record }) => {
        Object.assign(record.event, { type: ['tick'] });
      },
    ],
    [
      'a nature nobody has',
      ({ record, content }) => {
        Object.assign(record.principal, { kind: 'alien' });
        Object.assign(content.principal ?? {}, { kind: 'alien' });
      },
    ],
    [
      'a body without a field',
      ({ observations }) => {
        const body: Partial<NonNullable<Stored['body']>> =
          observations[0].body ?? {};
        delete body.causation;
      },
    ],
    [
      'a key no export has',
      (entry) => {
        Object.assign(entry, { note: 'x' });
      },
    ],
  ])('takes no entry with %s', async (_, touch) => {
    const verdict = await auditAfter((e, h) => {
      touch(e[3]);
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: 4, reason: 'record' });
  });

  test.each(DENIED)(
    'an erased person does not hide %s in the clear',
    async (_, touch) => {
      const verdict = await auditAfter((e, h) => {
        delete e[5].content.principal;
        touch(e[5]);
        rechain(e, h);
      });
      expect(verdict.diverged).toEqual({ at: 6, reason: 'record' });
    }
  );

  test.each<[string, Partial<Supervision>]>([
    ['with no settle', { last_settle: null }],
    [
      'with a settle that saw nothing',
      { last_settle: { generation: 6, evaluated_at: at(3700), seen: {} } },
    ],
  ])(
    'evidence from before an erased settle is found, forged %s',
    async (_, forged) => {
      const moves = [
        { now: at(10), readings: [level(9, 2)] },
        {
          now: at(3700),
          event: sent('resolve', { note: 'x' }, 'r'),
        },
        {
          now: at(3700),
          event: sent('settle', { outcome: 'done', note: 'x' }, 'r'),
          readings: [level(3700, 1, 4)],
        },
        { now: at(3710), readings: [level(3700, 1, 4)], forged },
      ];
      const history = historyOf({
        kind: levelKind,
        config: LEVEL_CONFIG,
        moves,
      });
      expect(history.entries[2].record.decision.reason).toBe('settled');
      delete history.entries[2].content.principal;
      expect(await audit(history)).toEqual({
        verified: false,
        diverged: { at: 4, reason: 'input' },
        unverifiable: [3],
      });
    }
  );

  test('a settle that failed settled nothing, though erased', async () => {
    const row = '/machine/states/review_overdue/on/settle/rows/0/set';
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/memory/schema/properties/last': { type: 'string', maxLength: 1 },
          '/memory/initial/last': '',
          [row]: { last: { var: 'event.input.note' } },
        },
      })
    );
    const readings = [level(20, 1, 2)];
    const history = historyOf({
      kind,
      config: LEVEL_CONFIG,
      moves: [
        { now: at(10), readings: [level(9, 2)] },
        { now: at(3700), readings },
        {
          now: at(3710),
          event: sent('settle', { outcome: 'done', note: 'xx' }, 'r'),
          readings,
        },
        { now: at(3720), readings },
      ],
    });
    expect(history.entries[2].record.decision.reason).toBe('memory_invalid');
    delete history.entries[2].content.principal;
    expect(await audit(history)).toEqual({
      verified: false,
      diverged: null,
      unverifiable: [3],
    });
  });

  test.each<[string, JsonValue]>([
    ['nothing', null],
    ['a list', []],
    ['an empty record', { record: {} }],
  ])('an entry that is %s is no record', async (_, entry) => {
    const { header, entries } = corrected();
    expect(await audit({ header, entries: [entries[0], entry] })).toMatchObject(
      { diverged: { at: 2, reason: 'record' } }
    );
  });

  test('reads one entry at a time, and none after a divergence', async () => {
    const { header, entries } = corrected();
    entries[3].record.decision.status = 'OK';
    let read = 0;
    const stream = async function* () {
      for (const entry of entries) {
        read += 1;
        yield entry;
      }
    };
    const verdict = await audit({ header, entries: stream() });
    expect(verdict.diverged?.at).toBe(4);
    expect(read).toBe(4);
  });

  test.each<[string, Partial<AuditHeader>]>([
    ['another format', { format: 'supervision/2' as 'supervision/1' }],
    ['a refused kind', { kind: {} }],
    ['a refused config', { config: {} }],
    ['a salt that is no hex', { config_salt: 'z'.repeat(32) }],
    ['a salt in upper case', { config_salt: 'A'.repeat(32) }],
    ['a time in another form', { created_at: '2026-01-01' }],
  ])('refuses a header with %s', async (_, edit) => {
    const { header, entries } = corrected();
    await expect(
      audit({ header: { ...header, ...edit }, entries })
    ).rejects.toThrow(RangeError);
  });
});
