import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseSource, ts } from './typescript.mjs';

const packagesDir = fileURLToPath(new URL('../../packages', import.meta.url));
const { load } = createRequire(path.join(packagesDir, 'server/package.json'))(
  'js-yaml'
);

const { schemas } = load(
  fs.readFileSync(
    path.join(packagesDir, 'server/src/rest/openapi/v1/supervisions.yaml'),
    'utf-8'
  )
).components;

/** The texts that the one type or property called `name` is made of. */
const wordsOf = ({ file, name }) => {
  const source = fs.readFileSync(
    path.join(packagesDir, 'control/src', file),
    'utf-8'
  );
  const found = [];
  const collect = (node, into) => {
    if (ts.isStringLiteralLikeNode(node)) into.push(node.text);
    node.forEachChild((child) => {
      collect(child, into);
    });
    return into;
  };
  const visit = (node) => {
    const isNamed =
      (ts.isTypeAliasDeclaration(node) || ts.isPropertyAssignment(node)) &&
      node.name.text === name;
    if (isNamed) found.push(collect(node.type ?? node.initializer, []));
    else node.forEachChild(visit);
  };
  visit(parseSource({ file, source }));
  assert.equal(found.length, 1, `${file} says ${name} once`);
  return found[0].sort();
};

const VOCABULARIES = [
  {
    file: 'kind/types.ts',
    name: 'meaning',
    published: schemas.SupervisionMeaning,
  },
  {
    file: 'kind/types.ts',
    name: 'Effect',
    published: schemas.SupervisionEffect,
  },
  {
    file: 'supervision/inputs.ts',
    name: 'InputStatus',
    published:
      schemas.SupervisionPreview.properties.inputs.items.properties.status,
  },
];

for (const { file, name, published } of VOCABULARIES) {
  test(`the API publishes each ${name} of the core, and no other`, () => {
    const words = wordsOf({ file, name });
    assert.ok(words.length > 1, 'it moved: point this test at it');
    assert.deepEqual([...published.enum].sort(), words);
  });
}
