import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { auditFile } from 'cli/auditFile';
import {
  audit,
  type AuditEntry,
  type AuditHeader,
  digestObservation,
  type JsonObject,
  type JsonValue,
  recordDigest,
  type Supervision,
} from 'src/index';

import { historyOf, restocked } from '../fixtures/history';
import {
  accepted,
  change,
  FOUR_EYES_CONFIG,
  RESTOCK_CONFIG,
} from '../fixtures/kinds';
import {
  at,
  fourEyes,
  level,
  reading,
  restock,
  sent,
} from '../fixtures/supervision';

const VERIFIED = { verified: true, diverged: null, unverifiable: [] };

/**
 * The verdict on the supervision after somebody touched what the host exported.
 */
const auditAfter = (
  touch: (entries: AuditEntry[], header: AuditHeader) => void
) => {
  const { header, entries } = restocked();
  touch(entries, header);
  return audit({ header, entries });
};

/** Writes the digests again from there on, as who owns the table could. */
const rechain = (entries: AuditEntry[], header: AuditHeader) => {
  let prev = entries[0].record.prev;
  for (const { record } of entries) {
    record.prev = prev;
    record.digest = recordDigest(record);
    prev = record.digest;
  }
  header.head = prev;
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

const other = `sha256s:${'0'.repeat(64)}`;

describe('audit', () => {
  test('redoes every decision of a supervision', async () => {
    const { header, entries } = restocked();
    expect(
      entries.map(({ record }) => {
        return record.decision.status;
      })
    ).toEqual([
      'ACT',
      'OK',
      'HELD',
      'ACT',
      'REVIEW',
      'OK',
      'WAIT',
      'OK',
      'CLOSED',
    ]);
    expect(await audit({ header, entries })).toEqual(VERIFIED);
  });

  test('takes a supervision with no record, and its genesis as the head', async () => {
    const { header } = historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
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
    const failing = historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
      moves: [
        { now: at(10), readings: [{ ...level(9, 1), value: { qty: 'x' } }] },
        { now: at(20), readings: [level(25, 1, 2)] },
        {
          now: at(26),
          readings: [{ ...level(25, 1, 2), withdrawn_by: 'obs_3' }],
        },
      ],
    });
    expect(failing.entries[0].record.decision.status).toBe('CONTROL_INVALID');
    expect(await audit(failing)).toEqual(VERIFIED);
    const voted = approved();
    expect(await audit(voted)).toEqual(VERIFIED);
  });

  test.each([
    ['action', { status: 'ACT', to: 'ordered' }],
    ['set', { status: 'OK' }],
  ])(
    'redoes a history by the same kind with its %s in another order',
    async (map, outcome) => {
      const readings = Array.from({ length: 65 }, (_, index) => {
        const id = String(index);
        return { ...level(9, 2), observation_id: id, stream_id: id };
      });
      // Each fails for a reason of its own, which tells the one read first.
      const crowded = { B: { var: 'inputs.level.value.qty' } };
      const mistyped = { a: { '+': [{ var: 'config.subject' }, 1] } };
      const historyWith = (entries: JsonObject) => {
        const tick = '/machine/states/normal/on/tick';
        const set = {
          '/memory/schema/properties': { B: {}, a: {} },
          '/memory/initial': { B: 0, a: 0 },
          [tick]: {
            needs: [],
            rows: [
              {
                id: 'both',
                when: true,
                reason: 'below_min',
                ...outcome,
                [map]: entries,
              },
            ],
          },
        };
        return historyOf({
          kind: accepted(change({ kind: 'restock', set })),
          config: RESTOCK_CONFIG,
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

  test.each<
    [string, (e: AuditEntry[], h: AuditHeader) => void, number, string]
  >([
    [
      'an edited record',
      (e) => {
        e[3].record.decision.status = 'OK';
      },
      4,
      'chain',
    ],
    [
      'a removed record',
      (e) => {
        e.splice(3, 1);
      },
      4,
      'sequence',
    ],
    [
      'two records in another order',
      (e) => {
        e.splice(3, 2, e[4], e[3]);
      },
      4,
      'sequence',
    ],
    [
      'a repeated record',
      (e) => {
        e.splice(3, 0, structuredClone(e[2]));
      },
      4,
      'sequence',
    ],
    [
      'a record after the head',
      (e, h) => {
        h.head = e[6].record.digest;
      },
      8,
      'head',
    ],
    [
      'a supervision cut at the end',
      (e) => {
        e.splice(7);
      },
      8,
      'head',
    ],
    [
      'a record of another supervision',
      (e) => {
        e[3].record.supervision_id = 'sup_2';
      },
      4,
      'sequence',
    ],
    [
      'another config',
      (_, h) => {
        h.config = { ...RESTOCK_CONFIG, min: 4 };
      },
      1,
      'chain',
    ],
    [
      'another kind',
      (_, h) => {
        h.kind = { ...restock, version: 3 };
      },
      1,
      'chain',
    ],
    [
      'the value of a reading',
      (e) => {
        const { body } = e[3].observations[0];
        if (body) body.value = { qty: 2 };
      },
      4,
      'input',
    ],
    [
      'the time of a reading',
      (e) => {
        const { body } = e[3].observations[0];
        if (body) body.recorded_at = at(38);
      },
      4,
      'input',
    ],
    [
      'who made a reading',
      (e) => {
        const { observer } = e[3].observations[0];
        if (observer) observer.identity = 'svc:other';
      },
      4,
      'input',
    ],
    [
      'the nature of who made a reading',
      (e) => {
        const { observer } = e[3].observations[0];
        if (observer) observer.kind = 'human';
      },
      4,
      'input',
    ],
    [
      'the input of an event',
      (e) => {
        e[5].content.input = { outcome: 'cancelled', note: 'x' };
      },
      6,
      'input',
    ],
    [
      'the id of an event',
      (e) => {
        e[5].content.event_id = null;
      },
      6,
      'input',
    ],
    [
      'an id given to the clock',
      (e) => {
        e[4].content.event_id = 'x';
      },
      5,
      'input',
    ],
    [
      'an action the supervision did not take',
      (e) => {
        e[2].content.action = { order_up_to: 1 };
      },
      3,
      'input',
    ],
    [
      'an action of another size',
      (e) => {
        e[3].content.action = { order_up_to: 1 };
      },
      4,
      'input',
    ],
    [
      'the memory after a decision',
      (e) => {
        const { memory } = e[3].content;
        if (memory) memory.open_action = 0;
      },
      4,
      'memory',
    ],
  ])('finds %s', async (_, touch, generation, reason) => {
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
        e[3].record.memory_commitment = other;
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
        e[2].record.stop = null;
      },
      3,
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
    const history = historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
      moves: [{ now: at(1), event: sent('close', null, 'r') }],
    });
    expect((await audit(history)).diverged).toEqual({
      at: 1,
      reason: 'sender',
    });
  });

  test('finds a record after the supervision was closed', async () => {
    const history = historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
      moves: [{ now: at(1), event: sent('close', null, 'p') }, { now: at(2) }],
    });
    expect((await audit(history)).diverged).toEqual({
      at: 2,
      reason: 'sequence',
    });
  });

  test('an erased person leaves the chain whole and the nature known', async () => {
    const { header, entries } = restocked();
    delete entries[5].content.principal;
    delete entries[5].salts.principal;
    delete entries[5].salts.request;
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
        kind: restock,
        config: RESTOCK_CONFIG,
        moves: seconds.map((second) => {
          return { now: at(second) };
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
      kind: restock,
      config: RESTOCK_CONFIG,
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
    const [{ body }] = restocked().entries[0].observations;
    if (!body) throw new Error('the history has no reading');
    const salt = new Uint8Array(16);
    expect(digestObservation({ body, salt })).not.toBe(
      digestObservation({ body: { ...body, withdraws: 'obs_0' }, salt })
    );
  });

  test('needs no memory where it can redo it', async () => {
    const { header, entries } = restocked();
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
      const forged = { ...honest, body: { ...body, value: { qty: 19 } } };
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
        if (stored.body) stored.body.value = { qty: 2 };
        delete stored.observer;
      },
    ],
    [
      'a value, with the salt of who observed it erased',
      (stored) => {
        if (stored.body) stored.body.value = { qty: 2 };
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

  test.each<[string, (e: AuditEntry) => void]>([
    [
      'another version of the kind',
      ({ record }) => {
        record.versions.kind.version = 7;
      },
    ],
    [
      'another config',
      ({ record }) => {
        record.versions.config_digest = other;
      },
    ],
    [
      'a state the supervision was not in',
      ({ record }) => {
        record.decision.state_from = 'normal';
      },
    ],
    [
      'a state the kind has not',
      ({ record, content }) => {
        record.decision.state_to = 'nowhere';
        delete content.memory;
      },
    ],
    [
      'a memory in another state',
      ({ content, salts }) => {
        if (content.memory) content.memory.state = 'blind';
        delete salts.memory;
      },
    ],
    [
      'an event the kind has not',
      ({ record }) => {
        record.event.type = 'other';
      },
    ],
    [
      'a time in another form',
      ({ record }) => {
        record.evaluated_at = 'yesterday';
      },
    ],
  ])('an erased person does not hide %s in the clear', async (_, touch) => {
    const verdict = await auditAfter((e, h) => {
      delete e[5].content.principal;
      touch(e[5]);
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: 6, reason: 'record' });
  });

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
        kind: restock,
        config: RESTOCK_CONFIG,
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
        kind: 'restock',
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
      config: RESTOCK_CONFIG,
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
    const { header, entries } = restocked();
    expect(await audit({ header, entries: [entries[0], entry] })).toMatchObject(
      { diverged: { at: 2, reason: 'record' } }
    );
  });

  test('reads one entry at a time, and none after a divergence', async () => {
    const { header, entries } = restocked();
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
    const { header, entries } = restocked();
    await expect(
      audit({ header: { ...header, ...edit }, entries })
    ).rejects.toThrow(RangeError);
  });
});

describe('the CLI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'control-audit-'));

  afterAll(() => {
    fs.rmSync(dir, { recursive: true });
  });

  const auditLines = async (lines: string[]) => {
    const file = path.join(dir, 'supervision.jsonl');
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    return auditFile(file);
  };

  const linesOf = ({
    header,
    entries,
  }: {
    header: AuditHeader;
    entries: AuditEntry[];
  }) => {
    return [header, ...entries].map((supervision) => {
      return JSON.stringify(supervision);
    });
  };

  test('exits 0 only when every decision was redone', async () => {
    const history = restocked();
    expect(await auditLines(linesOf(history))).toEqual({
      code: 0,
      output: 'verified: 9 generations',
    });
    delete history.entries[5].content.principal;
    delete history.entries[6].content.principal;
    expect(await auditLines(linesOf(history))).toEqual({
      code: 3,
      output: 'the chain holds, but 2 of 9 generations cannot be redone: 6, 7',
    });
  });

  test('the published history is the one this core writes', async () => {
    const file = path.join(
      __dirname,
      '../../../conformance/supervisions/restock.jsonl'
    );
    const published = fs.readFileSync(file, 'utf-8');
    // It holds its own kind: a later version of the kind does not change it.
    const kind = accepted(JSON.parse(published.split('\n')[0]).kind);
    expect(published).toBe(`${linesOf(restocked(kind)).join('\n')}\n`);
    expect((await auditFile(file)).code).toBe(0);
  });

  test('a line ends in a line feed, and in nothing else', async () => {
    const note = 'one\u2028two\u2029three\u0085four\rfive';
    const history = historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
      moves: [{ now: at(1), event: sent('resolve', { note }, 'r') }],
    });
    expect((await auditLines(linesOf(history))).code).toBe(0);
  });

  test('reads a file of many blocks, with no line feed at the end', async () => {
    const event = sent('resolve', { note: 'é'.repeat(500) }, 'r');
    const history = historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
      moves: Array.from({ length: 80 }, (_, second) => {
        return { now: at(second + 1), event };
      }),
    });
    const file = path.join(dir, 'long.jsonl');
    fs.writeFileSync(file, linesOf(history).join('\n'));
    expect(fs.statSync(file).size).toBeGreaterThan(2 * 2 ** 16);
    expect(await auditFile(file)).toEqual({
      code: 0,
      output: 'verified: 80 generations',
    });
  });

  test('lists the first generations of many', async () => {
    const history = historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
      moves: Array.from({ length: 22 }, (_, second) => {
        return { now: at(second + 1) };
      }),
    });
    for (const { content } of history.entries) delete content.input;
    const { output } = await auditLines(linesOf(history));
    expect(output).toMatch(/: 1, 2, .*, 19, 20 and 2 more$/);
  });

  test('prints no control character of the file', async () => {
    const { output } = await auditLines(['\u001b[31m']);
    expect(output).not.toContain('\u001b');
  });

  test('exits 1 on a divergence', async () => {
    const history = restocked();
    history.entries.splice(3, 1);
    expect(await auditLines(linesOf(history))).toEqual({
      code: 1,
      output: 'diverged at generation 4: sequence',
    });
  });

  test('exits 2 on a file it cannot read', async () => {
    const [header, first] = linesOf(restocked());
    for (const lines of [[], ['{'], ['{}'], [header, first, '{']]) {
      expect((await auditLines(lines)).code).toBe(2);
    }
    expect((await auditFile(path.join(dir, 'none.jsonl'))).code).toBe(2);
    expect((await auditFile(undefined)).output).toMatch(/^usage: /);
  });
});
