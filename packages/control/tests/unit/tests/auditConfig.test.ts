import fs from 'node:fs';
import path from 'node:path';

import {
  audit,
  type AuditEntry,
  type AuditHeader,
  commitPrincipal,
} from 'src/index';

import { ALTERED, DENIED, OTHER } from '../fixtures/alterations';
import {
  corrected,
  erasures,
  historyOf,
  rechain,
  withoutConfig,
} from '../fixtures/history';
import { accepted, change, LEVEL_CONFIG } from '../fixtures/kinds';
import { at, level, levelKind, SALTS, sent } from '../fixtures/supervision';

/** The verdict on the supervision with no config, after somebody touched it. */
const auditErased = (
  touch: (entries: AuditEntry[], header: AuditHeader) => void
) => {
  const { header, entries } = corrected();
  const erased = withoutConfig(header);
  touch(entries, erased);
  return audit({ header: erased, entries });
};

const HISTORIES = path.join(__dirname, '../../../conformance/supervisions');

describe('a config that may be erased', () => {
  test.each(fs.readdirSync(HISTORIES))(
    'no erasure accuses the honest history of %s',
    async (file) => {
      const text = fs.readFileSync(path.join(HISTORIES, file), 'utf-8');
      const lines = text.trimEnd().split('\n');
      const [header, ...entries] = lines.map((line) => {
        return JSON.parse(line);
      });
      for (const erased of erasures({ header, entries })) {
        expect((await audit(erased)).diverged).toBeNull();
      }
    }
  );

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
      kind: levelKind,
      config: LEVEL_CONFIG,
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
    ['its end in under a second', { action_until: at(40.001) }],
    ['an end that is no whole second', { action_until: at(41.5) }],
    ['an end that is no time', { action_until: 'z' }],
  ])('an erased config does not hide an action with %s', async (_, forged) => {
    const verdict = await auditErased((e, h) => {
      delete e[3].content.action;
      Object.assign(e[3].record.decision, forged);
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: 4, reason: 'record' });
  });

  test.each<[string, number, Partial<AuditEntry['record']['decision']>]>([
    ['a person settling at a clock', 5, { effect: 'settles' }],
    ['a confirmation by no evidence', 1, { effect: 'confirms' }],
    ['a wake after the close', 9, { wake_at: at(9999) }],
  ])('an erased config does not hide %s', async (_, generation, forged) => {
    const verdict = await auditErased((e, h) => {
      Object.assign(e[generation - 1].record.decision, forged);
      rechain(e, h);
    });
    expect(verdict.diverged).toEqual({ at: generation, reason: 'record' });
  });

  test('a deadline reads nothing that could fail', async () => {
    const { header, entries } = historyOf({
      kind: levelKind,
      config: LEVEL_CONFIG,
      moves: [
        { now: at(10), readings: [level(9, 2)] },
        {
          now: at(20),
          event: sent('settle', { outcome: 'done', note: 'x' }, 'r'),
        },
      ],
    });
    Object.assign(entries[1].record.decision, {
      status: 'CONTROL_INVALID',
      reason: 'evaluation_failed',
      rule_id: null,
    });
    rechain(entries, header);
    const { diverged } = await audit({
      header: withoutConfig(header),
      entries,
    });
    expect(diverged).toEqual({ at: 2, reason: 'record' });
  });

  test('only the config tells when an action ends, unless the kind does', async () => {
    const forgedBy = async (kind = levelKind) => {
      const { header, entries } = corrected(kind);
      // Sooner than the reading expires, so only the config could tell.
      entries[3].record.decision.action_until = at(2000);
      rechain(entries, header);
      return audit({ header: withoutConfig(header), entries });
    };
    expect((await forgedBy()).diverged).toBeNull();
    const after = '/machine/states/correcting/timeout/after';
    const constant = accepted(
      change({ kind: 'level', set: { [after]: { '+': [1800, 1800] } } })
    );
    const { header, entries } = corrected(constant);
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
        h.config = { ...LEVEL_CONFIG, act_at: 3 };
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
    const { header, entries } = corrected();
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
    const { header, entries } = corrected();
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
    const { header, entries } = corrected();
    await expect(
      audit({ header: { ...withoutConfig(header), ...edit }, entries })
    ).rejects.toThrow(RangeError);
  });
});
