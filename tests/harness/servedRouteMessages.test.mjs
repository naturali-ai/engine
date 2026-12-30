import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseSource, ts } from './typescript.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const CHOKEPOINT = 'errors/hintRoutes.ts';

/** The served path of a request, which a deployment may relay elsewhere. */
const REQUEST_PATHS = new Set([
  'ctx.path',
  'ctx.url',
  'ctx.originalUrl',
  'ctx.request.path',
  'ctx.request.url',
]);

/** A record of the served path, never shown to a caller, per file. */
const RECORDS = { 'middleware/audit.ts': 'action' };

const tsFiles = (dir) => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
};

/** The property a value is assigned to, through `a ?? b`, or `null`. */
const propertyOf = (node, sourceFile) => {
  let at = node.parent;
  while (at && ts.isBinaryExpression(at)) at = at.parent;
  return at && ts.isPropertyAssignment(at) ? at.name.getText(sourceFile) : null;
};

/** The request path an interpolation reads outside any call, or `null`. */
const requestPathIn = (node, sourceFile) => {
  const text = node.getText(sourceFile);
  if (REQUEST_PATHS.has(text)) return text;
  if (ts.isCallExpression(node)) return null;
  let found = null;
  node.forEachChild((child) => {
    found ??= requestPathIn(child, sourceFile);
  });
  return found;
};

const isMessageCall = (node, sourceFile) => {
  return (
    (ts.isNewExpression(node) &&
      node.expression.getText(sourceFile) === 'DomainError') ||
    (ts.isCallExpression(node) &&
      node.expression.getText(sourceFile) === 'ctx.throw')
  );
};

const literalText = (node) => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    return [
      node.head,
      ...node.templateSpans.map((s) => {
        return s.literal;
      }),
    ]
      .map((part) => {
        return part.text;
      })
      .join('');
  }
  return null;
};

/**
 * Every site in `source` naming a route other than through
 * `renderServedRoute`: a template interpolating the request's path, or a
 * DomainError or `ctx.throw` literal naming `/api/v1`.
 */
export const routeNamings = ({ file, source }) => {
  const sourceFile = parseSource({ file, source });
  const found = [];
  const at = (node, what) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile)
    );
    found.push(`${file}:${line + 1} ${what}`);
  };
  const visit = (node, inMessage) => {
    if (
      ts.isTemplateExpression(node) &&
      propertyOf(node, sourceFile) !== RECORDS[file]
    ) {
      for (const span of node.templateSpans) {
        const read = requestPathIn(span.expression, sourceFile);
        if (read) at(node, `interpolates ${read}`);
      }
    }
    if (inMessage && literalText(node)?.includes('/api/v1')) {
      at(node, 'names /api/v1');
    }
    const childInMessage = inMessage || isMessageCall(node, sourceFile);
    node.forEachChild((child) => {
      visit(child, childInMessage);
    });
  };
  visit(sourceFile, false);
  return found;
};

/**
 * A deployment relaying the API under `NATURALI_ENGINE_ROUTE_PREFIX` serves
 * none of this server's `/api/v1` paths, so a message naming a route renders
 * it through `renderServedRoute` (`errors/hintRoutes.ts`).
 */
describe('a message names a route under the route prefix', () => {
  test('the check catches the request path and an /api/v1 literal', () => {
    assert.deepEqual(
      routeNamings({
        file: 'x.ts',
        source: [
          'ctx.throw(404, `No route matches ${ctx.method} ${ctx.path}`);',
          "throw new DomainError('X', 'See /api/v1/agents.');",
          'const work = `The call to ${ctx.request.url}`;',
          'ctx.throw(403, `${ctx.method} ${path ?? ctx.path} is closed`);',
          'ctx.throw(404, `No route matches ${renderServedRoute({ path: ctx.path })}`);',
        ].join('\n'),
      }),
      [
        'x.ts:1 interpolates ctx.path',
        'x.ts:2 names /api/v1',
        'x.ts:3 interpolates ctx.request.url',
        'x.ts:4 interpolates ctx.path',
      ]
    );
  });

  test(`no message names a route but through ${CHOKEPOINT}`, () => {
    const hits = tsFiles(srcDir).flatMap((full) => {
      const file = path.relative(srcDir, full);
      if (file === CHOKEPOINT) return [];
      return routeNamings({ file, source: fs.readFileSync(full, 'utf-8') });
    });
    assert.deepEqual(hits, []);
  });
});
