import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const modelsDir = path.join(repoRoot, 'packages/postgresdb/src/models');

/**
 * The attributes that hold a caller's credential: a `tool_context` bag, an
 * authority whose serialized form carries an IAM token's layer, and the
 * recovery state of a turn paused on a client tool, which holds its bag.
 */
const CREDENTIAL_ATTRIBUTES = ['toolContext', 'authority', 'pendingState'];

/**
 * Each credential attribute of `source` not stored through `sealedColumn`: the
 * decorators of an attribute are the text since the declaration before it.
 */
const clearColumns = (source) => {
  const declarations = [...source.matchAll(/declare (\w+)\b/g)];
  return declarations
    .filter((match) => {
      return CREDENTIAL_ATTRIBUTES.includes(match[1]);
    })
    .filter((match) => {
      const previous = declarations[declarations.indexOf(match) - 1];
      const decorators = source.slice(
        previous ? previous.index + previous[0].length : 0,
        match.index
      );
      return !new RegExp(
        `@Column\\(\\s*sealedColumn\\(\\{\\s*attribute: '${match[1]}',`
      ).test(decorators);
    })
    .map((match) => {
      return match[1];
    });
};

const qualify = (entry) => {
  return (attribute) => {
    return `${entry}#${attribute}`;
  };
};

/**
 * A row stores a credential only encrypted, so every model attribute holding
 * one is a `sealedColumn` (`packages/postgresdb/src/utils/sealedColumn.ts`).
 */
describe('sealed columns', () => {
  test('every credential attribute is stored sealed', () => {
    const clear = fs
      .readdirSync(modelsDir)
      .filter((entry) => {
        return entry.endsWith('.ts');
      })
      .flatMap((entry) => {
        const source = stripComments(
          fs.readFileSync(path.join(modelsDir, entry), 'utf-8')
        );
        return clearColumns(source).map(qualify(entry));
      });
    assert.deepEqual(clear, []);
  });

  test('the check refuses a credential in a clear column', () => {
    const plain = `
      @Column({ type: DataType.JSON, allowNull: true })
      declare toolContext: Record<string, string> | null;`;
    const sealed = `
      @Column(sealedColumn({ attribute: 'authority', field: 'authority_sealed' }))
      declare authority: object | null;`;
    const misnamed = `
      @Column(sealedColumn({ attribute: 'authority', field: 'x' }))
      declare pendingState: object | null;`;
    assert.deepEqual(clearColumns(plain), ['toolContext']);
    assert.deepEqual(clearColumns(sealed), []);
    assert.deepEqual(clearColumns(misnamed), ['pendingState']);
  });
});
