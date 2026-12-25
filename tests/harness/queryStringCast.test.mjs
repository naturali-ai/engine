import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseSource, ts } from './typescript.mjs';

/**
 * A query value is `string | string[]`: a cast to `string` hands a repeated
 * parameter to lib as an array. Handlers read one value through
 * `parseStringQuery` (`rest/v1/queryParams.ts`), and `strictFields` refuses a
 * repeated parameter its spec does not type as an array.
 */

const ROUTES = fileURLToPath(
  new URL('../../packages/server/src/rest/v1', import.meta.url)
);

const unwrap = (node) => {
  let current = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
};

/** `ctx.query`, `args.ctx.query`, or a member of either. */
const readsQuery = (node) => {
  const target = unwrap(node);
  const isQuery = (expression) => {
    return (
      ts.isPropertyAccessExpression(expression) &&
      expression.name.text === 'query'
    );
  };
  if (isQuery(target)) return true;
  if (
    ts.isPropertyAccessExpression(target) ||
    ts.isElementAccessExpression(target)
  ) {
    return isQuery(unwrap(target.expression));
  }
  return false;
};

const queryCasts = ({ file, source }) => {
  const tree = parseSource({ file, source });
  const found = [];
  const visit = (node) => {
    if (ts.isAsExpression(node) && readsQuery(node.expression)) {
      found.push(`${file}: ${node.getText(tree).replace(/\s+/g, ' ')}`);
    }
    node.forEachChild(visit);
  };
  visit(tree);
  return found;
};

describe('query reads in src/rest/v1', () => {
  test('flags a cast of a query value', () => {
    assert.deepEqual(
      queryCasts({
        file: 'x.ts',
        source: [
          'const a = ctx.query.agent_id as string | undefined;',
          "const b = ctx.query['run_id'] as\n  string;",
          'const c = ctx.query as Record<string, string>;',
          'const d = (ctx.query as Record<string, string>).path;',
          'const e = args.ctx.query.name as string;',
        ].join('\n'),
      }).length,
      5
    );
  });

  test('no handler casts a query value', () => {
    const files = fs.readdirSync(ROUTES, { recursive: true }).filter((file) => {
      return file.endsWith('.ts');
    });
    const casts = files.flatMap((file) => {
      return queryCasts({
        file,
        source: fs.readFileSync(path.join(ROUTES, file), 'utf-8'),
      });
    });
    assert.deepEqual(casts, []);
  });
});
