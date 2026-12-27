import { createReadStream } from 'node:fs';

import { audit, type AuditHeader, type JsonValue } from '../src/index';

type Outcome = { code: 0 | 1 | 2 | 3; output: string };

const USAGE = 'usage: naturali-control-audit <supervision.jsonl>';

const MOST_LISTED = 20;

const listed = (generations: number[]): string => {
  const rest = generations.length - MOST_LISTED;
  const shown = generations
    .slice(0, MOST_LISTED)
    .join(', ')
    .replace(/^0\b/, 'the opening');
  return rest > 0 ? `${shown} and ${rest} more` : shown;
};

/** `readline` also ends a line at characters that JSON writes inside a text. */
const linesOf = async function* (file: string): AsyncGenerator<string> {
  let held: string[] = [];
  for await (const chunk of createReadStream(file, 'utf-8')) {
    const [rest, ...ended] = String(chunk).split('\n').reverse();
    for (const line of ended.reverse()) {
      yield [...held, line].join('');
      held = [];
    }
    held.push(rest);
  }
  const last = held.join('');
  if (last !== '') yield last;
};

/**
 * Audits the export of one supervision: the header, then one record a line. The
 * code is 0 when every decision was redone, 1 on a divergence, 2 when the file
 * is no export, and 3 when the chain holds but something was erased.
 */
export const auditFile = async (file: string | undefined): Promise<Outcome> => {
  if (file === undefined) return { code: 2, output: USAGE };
  let generations = 0;
  try {
    const lines = linesOf(file);
    const first = await lines.next();
    if (first.done) return { code: 2, output: 'the file is empty' };
    const header: AuditHeader = JSON.parse(first.value);
    const entries = async function* (): AsyncGenerator<JsonValue> {
      for await (const line of lines) {
        generations += 1;
        yield JSON.parse(line);
      }
    };
    const { diverged, unverifiable } = await audit({
      header,
      entries: entries(),
    });
    if (diverged) {
      const { at, reason } = diverged;
      return {
        code: 1,
        output: `diverged at ${at === 0 ? 'the opening' : `generation ${at}`}: ${reason}`,
      };
    }
    if (unverifiable.length > 0) {
      const output = `the chain of ${generations} generations holds, but cannot be redone at: ${listed(unverifiable)}`;
      return { code: 3, output };
    }
    return { code: 0, output: `verified: ${generations} generations` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The message may quote the file, and the terminal obeys some characters.
    const shown = message.replaceAll(/\p{Cc}/gu, '?');
    return { code: 2, output: `cannot audit ${file}: ${shown}` };
  }
};
