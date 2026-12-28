import {
  audit,
  type AuditEntry,
  type AuditHeader,
  commitObservation,
  commitPrincipal,
  openSupervision,
} from 'src/index';

import { historyOf, rechain, restocked } from '../fixtures/history';
import { RESTOCK_CONFIG } from '../fixtures/kinds';
import {
  at,
  CREATOR_SALT,
  level,
  restock,
  sent,
  withdrawal,
} from '../fixtures/supervision';

const VERIFIED = { verified: true, diverged: null, unverifiable: [] };

/** Commits the record to what the export holds, as who owns the table could. */
const commitAgain = ({ record, observations }: AuditEntry) => {
  const named = record.inputs.flatMap(({ candidates }) => {
    return candidates.flatMap((candidate) => {
      const { withdrawn_by } = candidate;
      return withdrawn_by ? [withdrawn_by, candidate] : [candidate];
    });
  });
  for (const evidence of named) {
    const { body, salt, observer } =
      observations.find(({ observation_id }) => {
        return observation_id === evidence.observation_id;
      }) ?? {};
    if (!body || !salt || !observer) continue;
    const bytes = Buffer.from(salt, 'hex');
    evidence.commitment = commitObservation({ body, salt: bytes });
    evidence.observer.commitment = commitPrincipal({
      principal: observer,
      salt: bytes,
    });
  }
};

/** The only reading is taken back by who made it. */
const withdrawn = () => {
  const taken = { ...level(9, 1), withdrawn_by: withdrawal(2) };
  return historyOf({
    kind: restock,
    config: RESTOCK_CONFIG,
    moves: [
      { now: at(10), readings: [level(9, 1)] },
      { now: at(11), readings: [taken] },
    ],
  });
};

/** The verdict after somebody touched what the header says. */
const auditOpening = (touch: (header: AuditHeader) => void) => {
  const { header, entries } = restocked();
  touch(header);
  return audit({ header, entries });
};

describe('what became of a reading', () => {
  test('redoes a decision without the reading that was withdrawn', async () => {
    const history = withdrawn();
    expect(history.entries[1].observations).toHaveLength(2);
    expect(await audit(history)).toEqual(VERIFIED);
  });

  test.each<[string, (entry: AuditEntry) => void, string]>([
    [
      'that is hidden',
      ({ record, observations }) => {
        record.inputs[0].candidates[0].withdrawn_by = null;
        observations.pop();
      },
      'decision',
    ],
    [
      'that is hidden, with the observation left',
      ({ record }) => {
        record.inputs[0].candidates[0].withdrawn_by = null;
      },
      'record',
    ],
    [
      'of another reading',
      ({ observations: [, stored] }) => {
        if (stored.body) stored.body.withdraws = 'obs_9';
      },
      'input',
    ],
    [
      'of nothing',
      ({ observations: [, stored] }) => {
        if (stored.body) stored.body.withdraws = null;
      },
      'input',
    ],
    [
      'in another stream',
      ({ observations: [, stored] }) => {
        if (stored.body) stored.body.stream_id = 'stream_other';
      },
      'input',
    ],
    [
      'by somebody else',
      ({ observations: [, stored] }) => {
        if (stored.observer) stored.observer.identity = 'svc:other';
      },
      'input',
    ],
    [
      'at another place',
      ({ observations: [, stored] }) => {
        if (stored.body) stored.body.stream_seq = 3;
      },
      'input',
    ],
  ])('finds a withdrawal %s', async (_, touch, reason) => {
    const { header, entries } = withdrawn();
    const [, entry] = entries;
    touch(entry);
    commitAgain(entry);
    rechain(entries, header);
    expect((await audit({ header, entries })).diverged).toEqual({
      at: 2,
      reason,
    });
  });

  test('a withdrawal cannot stand for the reading it takes back', async () => {
    const { header, entries } = withdrawn();
    const [, entry] = entries;
    const [candidate] = entry.record.inputs[0].candidates;
    Object.assign(candidate, candidate.withdrawn_by, { withdrawn_by: null });
    entry.observations.shift();
    rechain(entries, header);
    expect((await audit({ header, entries })).diverged).toEqual({
      at: 2,
      reason: 'input',
    });
  });

  test('never verifies a withdrawal that nobody made', async () => {
    const { header, entries } = restocked();
    const [{ record }] = entries;
    record.inputs[0].candidates[0].withdrawn_by = withdrawal(2);
    record.seen = { stream_m: 2 };
    rechain(entries, header);
    expect(await audit({ header, entries })).toMatchObject({
      verified: false,
      unverifiable: [1],
    });
  });

  test('an erased withdrawal cannot be redone', async () => {
    const { header, entries } = withdrawn();
    delete entries[1].observations[1].body;
    expect(await audit({ header, entries })).toEqual({
      verified: false,
      diverged: null,
      unverifiable: [2],
    });
  });

  const decidedOnErased = () => {
    const erased = { ...level(9, 1), redacted: true };
    return historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
      moves: [{ now: at(10), readings: [erased] }],
    });
  };

  test('never verifies a decision on what was erased by then', async () => {
    const { header, entries } = decidedOnErased();
    expect(entries[0].record.inputs[0].status).toBe('redacted');
    expect(entries[0].observations[0].body).toBeUndefined();
    expect(await audit({ header, entries })).toEqual({
      verified: false,
      diverged: null,
      unverifiable: [1],
    });
  });

  test('finds a reading that is called erased, and is there', async () => {
    const { header, entries } = decidedOnErased();
    const [{ observations }] = restocked().entries;
    entries[0].observations = observations;
    commitAgain(entries[0]);
    rechain(entries, header);
    expect((await audit({ header, entries })).diverged).toEqual({
      at: 1,
      reason: 'input',
    });
  });
});

describe('who opened the supervision', () => {
  test.each<[string, (header: AuditHeader) => void, number, string]>([
    [
      'who opened it',
      ({ content }) => {
        if (content.creator) content.creator.identity = 'user:other';
      },
      0,
      'input',
    ],
    [
      'the nature of who opened it',
      ({ creator }) => {
        creator.kind = 'agent';
      },
      0,
      'input',
    ],
    [
      'the nature of who opened it, erased',
      ({ creator, content, salts }) => {
        creator.kind = 'agent';
        delete content.creator;
        delete salts.creator;
      },
      1,
      'chain',
    ],
    [
      'a salt of the opening that is no number',
      ({ salts }) => {
        salts.creator = 'z'.repeat(32);
      },
      0,
      'record',
    ],
  ])('finds %s changed', async (_, touch, generation, reason) => {
    const verdict = await auditOpening(touch);
    expect(verdict.diverged).toEqual({ at: generation, reason });
  });

  test('finds a supervision that its config lets nobody like that open', async () => {
    const verdict = await auditOpening((header) => {
      const { principal } = sent('close', null, 'r');
      header.content.creator = principal;
      header.creator.commitment = commitPrincipal({
        principal,
        salt: CREATOR_SALT,
      });
    });
    expect(verdict.diverged).toEqual({ at: 0, reason: 'sender' });
  });

  test('reads every byte that a salt may have', async () => {
    const { header } = restocked();
    const config_salt = Uint8Array.from({ length: 16 }, (_, index) => {
      return 255 - index * 17;
    });
    const { supervision } = openSupervision({
      ...header,
      config: RESTOCK_CONFIG,
      config_salt,
    });
    const { head, config_commitment } = supervision;
    const written = Buffer.from(config_salt).toString('hex');
    expect(
      await audit({
        header: { ...header, config_salt: written, config_commitment, head },
        entries: [],
      })
    ).toEqual(VERIFIED);
  });

  test('does not verify an opening whose creator is erased', async () => {
    const { header, entries } = restocked();
    delete header.content.creator;
    expect(await audit({ header, entries })).toEqual({
      verified: false,
      diverged: null,
      unverifiable: [0],
    });
  });
});
