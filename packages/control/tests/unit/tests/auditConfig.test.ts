import {
  audit,
  type AuditEntry,
  type AuditHeader,
  commitPrincipal,
} from 'src/index';

import { ALTERED, DENIED, OTHER } from '../fixtures/alterations';
import {
  historyOf,
  rechain,
  restocked,
  withoutConfig,
} from '../fixtures/history';
import { accepted, change, RESTOCK_CONFIG } from '../fixtures/kinds';
import { at, restock, SALTS, sent } from '../fixtures/supervision';

/** The verdict on the supervision with no config, after somebody touched it. */
const auditErased = (
  touch: (entries: AuditEntry[], header: AuditHeader) => void
) => {
  const { header, entries } = restocked();
  const erased = withoutConfig(header);
  touch(entries, erased);
  return audit({ header: erased, entries });
};

describe('a config that may be erased', () => {
  test.each(ALTERED)(
    'an erased config does not hide %s',
    async (_, touch, generation, reason) => {
      expect(await auditErased(touch)).toEqual({
        verified: false,
        diverged: { at: generation, reason },
        unverifiable: [...Array(generation).keys()],
      });
    }
  );

  test.each(DENIED)(
    'an erased config does not hide %s in the clear',
    async (_, touch) => {
      const verdict = await auditErased((e, h) => {
        touch(e[5]);
        rechain(e, h);
      });
      expect(verdict.diverged).toEqual({ at: 6, reason: 'record' });
    }
  );

  test('an erased config leaves the chain whole, and nothing redone', async () => {
    const all = { verified: false, diverged: null };
    expect(await auditErased(() => {})).toEqual({
      ...all,
      unverifiable: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
    const { header } = historyOf({
      kind: restock,
      config: RESTOCK_CONFIG,
      moves: [],
    });
    expect(await audit({ header: withoutConfig(header), entries: [] })).toEqual(
      { ...all, unverifiable: [0] }
    );
  });

  test.each<[string, Partial<AuditEntry['record']['decision']>]>([
    ['no commitment', { action_commitment: null }],
    ['no end', { action_until: null }],
    ['its end at once', { action_until: at(40) }],
    ['an end that is no time', { action_until: 'z' }],
  ])('an erased config does not hide an action with %s', async (_, forged) => {
    const verdict = await auditErased((e, h) => {
      delete e[3].content.action;
      Object.assign(e[3].record.decision, forged);
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: 4, reason: 'record' });
  });

  test('only the config tells when an action ends, unless the kind does', async () => {
    const forgedBy = async (kind = restock) => {
      const { header, entries } = restocked(kind);
      entries[3].record.decision.action_until = at(9999);
      rechain(entries, header);
      return audit({ header: withoutConfig(header), entries });
    };
    expect((await forgedBy()).diverged).toBeNull();
    const after = '/machine/states/ordered/timeout/after';
    const constant = accepted(
      change({ kind: 'restock', set: { [after]: { '+': [1800, 1800] } } })
    );
    const { header, entries } = restocked(constant);
    expect(
      (await audit({ header: withoutConfig(header), entries })).diverged
    ).toBeNull();
    expect((await forgedBy(constant)).diverged).toEqual({
      at: 4,
      reason: 'record',
    });
  });

  test('only the config tells who has a role', async () => {
    const { diverged } = await auditErased((e, h) => {
      const { principal } = sent('close', null, 'r');
      const { record, content } = e[8];
      content.principal = principal;
      record.principal.commitment = commitPrincipal({
        principal,
        salt: SALTS.principal,
      });
      rechain(e, h);
    });
    expect(diverged).toBeNull();
  });

  test.each<[string, (h: AuditHeader) => void]>([
    [
      'another config',
      (h) => {
        h.config = { ...RESTOCK_CONFIG, min: 4 };
      },
    ],
    [
      'another salt',
      (h) => {
        h.config_salt = '0'.repeat(32);
      },
    ],
    [
      'another commitment',
      (h) => {
        h.config_commitment = OTHER;
      },
    ],
  ])('finds %s than the header commits to', async (_, touch) => {
    const { header, entries } = restocked();
    touch(header);
    expect(await audit({ header, entries })).toEqual({
      verified: false,
      diverged: { at: 0, reason: 'input' },
      unverifiable: [],
    });
  });

  test.each<[string, Partial<AuditHeader>]>([
    ['a config without its salt', { config_salt: undefined }],
    ['a salt without its config', { config: undefined }],
  ])('refuses %s', async (_, edit) => {
    const { header, entries } = restocked();
    await expect(
      audit({ header: { ...header, ...edit }, entries })
    ).rejects.toThrow(RangeError);
  });

  test.each<[string, Partial<AuditHeader>]>([
    ['another format', { format: 'supervision/2' as 'supervision/1' }],
    ['a refused kind', { kind: {} }],
    ['no commitment of it', { config_commitment: undefined }],
    ['a time in another form', { created_at: '2026-01-01' }],
  ])('refuses a header with no config, and %s', async (_, edit) => {
    const { header, entries } = restocked();
    await expect(
      audit({ header: { ...withoutConfig(header), ...edit }, entries })
    ).rejects.toThrow(RangeError);
  });
});
