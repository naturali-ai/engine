import fs from 'node:fs';
import path from 'node:path';

import { audit, type AuditVerdict, type JsonObject } from 'src/index';

import { withoutConfig } from '../fixtures/history';
import { type Edit, edit, readJson } from '../fixtures/kinds';

type Case = Edit & {
  name: string;
  supervision: string;
  /** How many records are left of it: all, if it does not say. */
  generations?: number;
  /** `null` where the header is of no supervision. */
  verdict: AuditVerdict | null;
};

const cases: Case[] = readJson('audits.json');

/** The header, then the entry of each generation at its number. */
const linesOf = ({ supervision, generations = Infinity }: Case) => {
  const file = `../../../conformance/supervisions/${supervision}.jsonl`;
  const text = fs.readFileSync(path.join(__dirname, file), 'utf-8').trimEnd();
  const lines: JsonObject[] = text.split('\n').map((line) => {
    return JSON.parse(line);
  });
  return lines.slice(0, generations + 1);
};

describe('the published audits', () => {
  test.each(cases)('$name', async ({ verdict, ...given }) => {
    const [header, ...entries] = edit(linesOf({ ...given, verdict }), given);
    const found = audit({ header: header as never, entries });
    await (verdict
      ? expect(found).resolves.toEqual(verdict)
      : expect(found).rejects.toThrow(RangeError));
  });

  // The rest is found by the config itself, or by the step that needs it.
  test.each(
    cases.filter(({ verdict }) => {
      const { at = 0, reason = '' } = verdict?.diverged ?? {};
      return (
        at > 0 && !['decision', 'memory', 'record', 'sender'].includes(reason)
      );
    })
  )('$name, with no config', async ({ verdict, ...given }) => {
    const [header, ...entries] = edit(linesOf({ ...given, verdict }), given);
    const erased = withoutConfig(header as never);
    const { diverged } = await audit({ header: erased, entries });
    expect(diverged).toEqual(verdict?.diverged);
  });

  test('show each way that an audit ends', () => {
    const shown = cases.map(({ verdict }) => {
      if (!verdict) return 'refused';
      const { verified, diverged } = verdict;
      return diverged?.reason ?? (verified ? 'verified' : 'erased');
    });
    expect([...new Set(shown)].sort()).toEqual([
      'chain',
      'decision',
      'erased',
      'head',
      'input',
      'memory',
      'record',
      'refused',
      'sender',
      'sequence',
      'verified',
    ]);
  });
});
