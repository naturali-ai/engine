import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { openProject, ts } from './typescript.mjs';

/**
 * A promise is never null and always true, so `read() ?? fallback` without an
 * `await` never reaches its fallback, and the compiler accepts it. Nothing in
 * `src` decides on a value that is a promise and nothing else; one that may be
 * absent, such as a cached promise, is a fair question.
 */

const packagesDir = fileURLToPath(new URL('../../packages', import.meta.url));

const DECIDING = new Set(['??', '||', '&&']);

/** The expression `node` decides on, if it decides on one. */
const decidedOn = (node) => {
  if (ts.isBinaryExpression(node)) {
    return DECIDING.has(node.operatorToken.getText()) ? node.left : null;
  }
  if (ts.isConditionalExpression(node)) return node.condition;
  if (ts.isPrefixUnaryExpression(node)) {
    return node.getText().startsWith('!') ? node.operand : null;
  }
  return ts.isIfStatement(node) || ts.isWhileStatement(node)
    ? node.expression
    : null;
};

const decisionsOf = (root) => {
  const found = [];
  const visit = (node) => {
    const decided = decidedOn(node);
    if (decided) found.push(decided);
    node.forEachChild(visit);
  };
  visit(root);
  return found;
};

/** Every decision on a promise under `dir`, and how many decisions it read. */
export const promisesDecidedOn = (dir) => {
  const { program, checker } = openProject(path.join(dir, 'tsconfig.json'));
  const src = path.join(dir, 'src') + path.sep;
  const found = [];
  let read = 0;
  for (const file of program.getSourceFileNames()) {
    if (!file.startsWith(src)) continue;
    const tree = program.getSourceFile(file);
    const decisions = decisionsOf(tree);
    if (decisions.length === 0) continue;
    read += decisions.length;
    for (const [at, type] of checker.getTypeAtLocation(decisions).entries()) {
      if (type.getSymbol()?.name !== 'Promise') continue;
      const start = decisions[at].getStart();
      const { line } = tree.getLineAndCharacterOfPosition(start);
      found.push(`${path.relative(dir, file)}:${line + 1}`);
    }
  }
  return { found, read };
};

describe('no condition is a promise nobody awaited', () => {
  for (const name of ['server', 'control', 'postgresdb']) {
    test(`in packages/${name}`, () => {
      const { found, read } = promisesDecidedOn(path.join(packagesDir, name));
      assert.ok(read > 0);
      assert.deepEqual(found, [], 'Await it before deciding on it.');
    });
  }

  test('each form of one is found, and a promise that may be absent is not', (t) => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'unawaited-'))
    );
    t.after(() => {
      fs.rmSync(dir, { recursive: true });
    });
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, lib: ['ES2024'], types: [] },
        include: ['src'],
      })
    );
    fs.writeFileSync(
      path.join(dir, 'src/a.ts'),
      [
        'declare const read: () => Promise<string | null>;',
        'declare const cached: Promise<string> | undefined;',
        "export const a = () => read() ?? 'x';",
        "export const b = () => (read() ? 'x' : 'y');",
        'export const c = () => !read();',
        "export const d = async () => (await read()) ?? 'x';",
        'export const e = () => cached ?? read();',
      ].join('\n')
    );
    assert.deepEqual(promisesDecidedOn(dir).found, [
      'src/a.ts:3',
      'src/a.ts:4',
      'src/a.ts:5',
    ]);
  });
});
