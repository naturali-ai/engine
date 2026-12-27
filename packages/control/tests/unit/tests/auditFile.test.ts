import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { auditFile } from 'cli/auditFile';
import type { AuditEntry, AuditHeader } from 'src/index';

import { historyOf, restocked } from '../fixtures/history';
import { accepted, RESTOCK_CONFIG } from '../fixtures/kinds';
import { at, restock, sent } from '../fixtures/supervision';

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
      output: 'the chain of 9 generations holds, but cannot be redone at: 6, 7',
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
    history.entries.splice(20);
    history.header.head = history.entries[19].record.digest;
    const { output: all } = await auditLines(linesOf(history));
    expect(all).toMatch(/: 1, 2, .*, 19, 20$/);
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
    expect(await auditFile(undefined)).toEqual({
      code: 2,
      output: expect.stringMatching(/^usage: /),
    });
  });
});
