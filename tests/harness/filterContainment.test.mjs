import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');
const libDir = path.join(srcDir, 'lib');

/**
 * Both annotation bags are asked the same question on a read — does this bag
 * hold these pairs, exactly as stored — and JSONB containment is the answer.
 * `?tags=key:value` is the query-string spelling of equality on `tags`, and
 * the `metadata` filter's `eq` and `in` are the same match on `metadata`.
 * `structuredFilter.ts` writes both: tags through its helper, a filter through
 * `@ttoss/metadata-postgresdb`.
 *
 * A second site spelling `Op.contains` is a second matching rule: the one that
 * decides on its own whether a bag with no pairs narrows anything, whether the
 * fragment is assigned over a compiled policy or ANDed beside it, and whether
 * the operand is an object or JSON text.
 */
describe('bag containment', () => {
  /** Source with comments dropped, so prose naming the operator is not a hit. */
  const code = (file) => {
    return stripComments(fs.readFileSync(file, 'utf-8'));
  };

  /**
   * `guardrailRuntimeMetrics.ts` asks array membership, not bag equality: a
   * usage event's `guardrail_ids` is a list of ids, with no pairs to match;
   * `attachedPolicies.ts` the same of an agent's or a trigger's `policy_ids`,
   * and `channelDeliveries.ts` of a delivery's `provider_message_ids`.
   */
  const SPELLS_CONTAINMENT = [
    'attachedPolicies.ts',
    'channelDeliveries.ts',
    'structuredFilter.ts',
    'guardrailRuntimeMetrics.ts',
  ];

  const sources = () => {
    return fs
      .readdirSync(srcDir, { recursive: true })
      .filter((entry) => {
        return typeof entry === 'string' && entry.endsWith('.ts');
      })
      .sort();
  };

  test('one helper writes every containment fragment', () => {
    const spelling = fs
      .readdirSync(libDir, { recursive: true })
      .filter((entry) => {
        return (
          typeof entry === 'string' &&
          entry.endsWith('.ts') &&
          !SPELLS_CONTAINMENT.includes(path.basename(entry))
        );
      })
      .filter((entry) => {
        return /Op\.contains/.test(code(path.join(libDir, entry)));
      })
      .sort();

    assert.deepEqual(spelling, []);
  });

  /**
   * `@ttoss/metadata-postgresdb` pairs a range with the type guard that keeps
   * it honest; a `jsonb_typeof` here is a second compiler.
   */
  test('no source writes a JSON-field range of its own', () => {
    const typed = sources().filter((entry) => {
      return /fn:\s*'typeof'|jsonb_typeof/.test(code(path.join(srcDir, entry)));
    });

    assert.deepEqual(typed, []);
  });

  /** Read or compiled elsewhere, a filter skips the engine's error or its limits. */
  test('one module reads and compiles filters', () => {
    const direct = sources().filter((entry) => {
      return /\b(readMetadataFilter|parseMetadataFilter|toMetadataWhere)\b/.test(
        code(path.join(srcDir, entry))
      );
    });

    assert.deepEqual(direct, [path.join('lib', 'structuredFilter.ts')]);
  });
});
