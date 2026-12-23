import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseSource, ts } from './typescript.mjs';

const harnessDir = fileURLToPath(new URL('.', import.meta.url));

/** The root's `typescript` is 6, kept only for tools this repo does not write. */
describe('the harness reads source with TypeScript 7', () => {
  test('no harness file imports the root copy of typescript', () => {
    const importers = fs.readdirSync(harnessDir).filter((file) => {
      return (
        file.endsWith('.mjs') &&
        /^import .* from 'typescript(\/.*)?';$/m.test(
          fs.readFileSync(`${harnessDir}/${file}`, 'utf-8')
        )
      );
    });
    assert.deepEqual(importers, []);
  });

  test('a parsed file answers its nodes, parents, text and lines', () => {
    const tree = parseSource({ file: 'x.ts', source: "f();\ng('a');\n" });
    const call = tree.statements[1].expression;
    assert.ok(ts.isCallExpression(call));
    assert.equal(call.getText(), "g('a')");
    assert.equal(call.parent, tree.statements[1]);
    assert.equal(tree.getLineAndCharacterOfPosition(call.getStart()).line, 1);
  });
});
