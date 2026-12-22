import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MODELS = path.join(ROOT, 'packages/postgresdb/src/models');
const SRC = path.join(ROOT, 'packages/server/src');

const HELPER = 'orderedHasMany';

/** Reads that sum or filter by the joined rows and never answer them. */
const ORDER_FREE = new Set([
  'lib/quotaEnforcement.ts:components',
  'lib/shareLifecycle.ts:acceptances',
  'lib/shareLinks.ts:acceptances',
]);

const sourcesUnder = (directory) => {
  return fs
    .readdirSync(directory, { recursive: true })
    .filter((file) => {
      return file.endsWith('.ts');
    })
    .map((file) => {
      const text = fs.readFileSync(path.join(directory, file), 'utf-8');
      return {
        file: file.split(path.sep).join('/'),
        tree: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true),
      };
    });
};

const walk = (node, visit) => {
  visit(node);
  ts.forEachChild(node, (child) => {
    walk(child, visit);
  });
};

/** `model:alias` of every has-many association the models declare. */
const hasManyAliases = () => {
  const aliases = new Set();
  for (const { tree } of sourcesUnder(MODELS)) {
    walk(tree, (node) => {
      if (!ts.isPropertyDeclaration(node)) return;
      const many = (ts.getDecorators(node) ?? []).some((decorator) => {
        return /^@(HasMany|BelongsToMany)\(/.test(decorator.getText(tree));
      });
      if (!many) return;
      assert.ok(
        node.type && ts.isArrayTypeNode(node.type),
        `${node.getText(tree)} is not declared as an array`
      );
      aliases.add(
        `${node.type.elementType.getText(tree)}:${node.name.getText(tree)}`
      );
    });
  }
  return aliases;
};

const propertyText = (literal, name, tree) => {
  const property = literal.properties.find((entry) => {
    return ts.isPropertyAssignment(entry) && entry.name.getText(tree) === name;
  });
  return property?.initializer.getText(tree);
};

/** Every has-many include, and whether the helper orders it. */
const hasManyIncludes = (aliases) => {
  const found = [];
  for (const { file, tree } of sourcesUnder(SRC)) {
    walk(tree, (node) => {
      if (!ts.isObjectLiteralExpression(node)) return;
      const model = propertyText(node, 'model', tree)?.replace(/^db\./, '');
      const alias = propertyText(node, 'as', tree)?.replaceAll("'", '');
      if (!aliases.has(`${model}:${alias}`)) return;
      const { parent } = node;
      found.push({
        site: `${file}:${alias}`,
        ordered:
          ts.isCallExpression(parent) &&
          parent.expression.getText(tree) === HELPER,
      });
    });
  }
  return found;
};

/** Postgres answers joined rows in any order, so one that is read states it. */
describe('a has-many read states its order', () => {
  const aliases = hasManyAliases();
  const includes = hasManyIncludes(aliases);

  test('the scan sees the associations and their reads', () => {
    assert.ok(aliases.has('FormationResource:formationResources'));
    assert.ok(includes.length >= ORDER_FREE.size);
  });

  test(`every has-many include goes through ${HELPER}`, () => {
    const unordered = includes
      .filter(({ site, ordered }) => {
        return !ordered && !ORDER_FREE.has(site);
      })
      .map(({ site }) => {
        return site;
      });
    assert.deepEqual(unordered, []);
  });

  test('every order-free exemption still names a read', () => {
    const sites = new Set(
      includes.map(({ site }) => {
        return site;
      })
    );
    assert.deepEqual(
      [...ORDER_FREE].filter((site) => {
        return !sites.has(site);
      }),
      []
    );
  });

  test('a formation reads its resources through one ordered query', () => {
    const readers = sourcesUnder(SRC).filter(({ tree }) => {
      return tree.text.includes('FormationResource.findAll(');
    });
    assert.deepEqual(
      readers.map(({ file }) => {
        return file;
      }),
      ['lib/formationsResources.ts']
    );
  });
});
