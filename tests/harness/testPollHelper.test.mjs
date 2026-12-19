import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const unitDir = path.join(repoRoot, 'packages/server/tests/unit');

/**
 * Waiting on work the request did not finish goes through
 * `fixtures/poll.ts`: one budget, and exhaustion reports the last value read.
 * A loop that sleeps between reads is a local copy of it; one that re-reads
 * back to back until a count runs out is a copy without the budget.
 */
const HELPER = 'fixtures/poll.ts';

/** The suites and their fixtures; the database lifecycle beside them retries on errors, it does not poll. */
const SUITE_DIRS = /^(tests|fixtures)\//;

const LOOPS = new Set([
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
]);

/** `new Promise((resolve) => setTimeout(resolve, n))`: its executor. */
const isPromiseExecutor = (node) => {
  const parent = node.parent;
  return (
    ts.isNewExpression(parent) &&
    ts.isIdentifier(parent.expression) &&
    parent.expression.text === 'Promise'
  );
};

/** The loop `node` runs in, within its own function; a sleep's executor is transparent. */
const enclosingLoop = (node) => {
  for (let at = node.parent; at; at = at.parent) {
    if (LOOPS.has(at.kind)) return at;
    if (ts.isFunctionLike(at) && !isPromiseExecutor(at)) return undefined;
  }
  return undefined;
};

const calleeName = (call) => {
  return ts.isIdentifier(call.expression) ? call.expression.text : undefined;
};

/** `import { setTimeout as delay } from 'node:timers/promises'` → `['delay']`. */
const timerImports = (node) => {
  if (
    !ts.isImportDeclaration(node) ||
    !/timers\/promises$/.test(node.moduleSpecifier.text)
  ) {
    return [];
  }
  const bindings = node.importClause?.namedBindings;
  if (!bindings || !ts.isNamedImports(bindings)) return [];
  return bindings.elements.map((element) => {
    return element.name.text;
  });
};

/** `const sleep = (ms) => new Promise((r) => setTimeout(r, ms))` → `['sleep']`. */
const timerWrappers = (node, sourceFile) => {
  const wraps =
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    ts.isArrowFunction(node.initializer) &&
    /\bsetTimeout\(/.test(node.initializer.getText(sourceFile));
  return wraps ? [node.name.text] : [];
};

/** Names that sleep: `node:timers/promises` imports and local `setTimeout` wrappers. */
const sleepNames = (sourceFile) => {
  const names = new Set(['setTimeout']);
  const visit = (node) => {
    for (const name of [
      ...timerImports(node),
      ...timerWrappers(node, sourceFile),
    ]) {
      names.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
};

/** Line numbers of every sleep a loop runs between reads. */
export const localPollLoops = (args) => {
  const sourceFile = ts.createSourceFile(
    args.file,
    args.source,
    ts.ScriptTarget.Latest,
    true
  );
  const sleeps = sleepNames(sourceFile);
  const lines = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      sleeps.has(calleeName(node)) &&
      enclosingLoop(node)
    ) {
      lines.push(
        sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return lines;
};

const ownNodes = (loop) => {
  const nodes = [];
  const visit = (node) => {
    nodes.push(node);
    if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
  };
  visit(loop.statement);
  return nodes;
};

/** `break` that leaves `loop`, or `return`, under an `if` inside it. */
const exitsConditionally = (node, loop) => {
  if (!ts.isBreakStatement(node) && !ts.isReturnStatement(node)) return false;
  let guarded = false;
  for (let at = node.parent; at && at !== loop; at = at.parent) {
    if (ts.isIfStatement(at)) guarded = true;
    const inner =
      LOOPS.has(at.kind) ||
      ts.isSwitchStatement(at) ||
      ts.isLabeledStatement(at);
    if (ts.isBreakStatement(node) && inner) return false;
  }
  return guarded;
};

const declaredNames = (nodes) => {
  return new Set(
    nodes
      .filter((node) => {
        return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name);
      })
      .map((node) => {
        return node.name.text;
      })
  );
};

const ASSIGNMENTS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

/**
 * Whether the next pass differs from this one by more than the read: a cursor
 * walk or a stream reader writes a variable from outside the loop; a poll
 * only keeps what it awaited.
 */
const carriesState = (nodes, inner) => {
  return nodes.some((node) => {
    if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      return (
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken) &&
        ts.isIdentifier(node.operand) &&
        !inner.has(node.operand.text)
      );
    }
    return (
      ts.isBinaryExpression(node) &&
      ASSIGNMENTS.has(node.operatorToken.kind) &&
      ts.isIdentifier(node.left) &&
      !inner.has(node.left.text) &&
      !ts.isAwaitExpression(node.right)
    );
  });
};

/** A `for` whose counter the body reads walks data; an unread one only bounds attempts. */
const readsItsCounter = (loop, nodes) => {
  if (
    !ts.isForStatement(loop) ||
    !loop.initializer ||
    !ts.isVariableDeclarationList(loop.initializer)
  ) {
    return false;
  }
  const counters = declaredNames(loop.initializer.declarations);
  return nodes.some((node) => {
    return ts.isIdentifier(node) && counters.has(node.text);
  });
};

/**
 * Line numbers of every loop that re-reads with no sleep and exits on what it
 * read; a loop that yields produces values rather than waiting on one.
 */
export const sleeplessPollLoops = (args) => {
  const sourceFile = ts.createSourceFile(
    args.file,
    args.source,
    ts.ScriptTarget.Latest,
    true
  );
  const sleeps = sleepNames(sourceFile);
  const lines = [];
  const visit = (node) => {
    if (
      LOOPS.has(node.kind) &&
      !ts.isForOfStatement(node) &&
      !ts.isForInStatement(node)
    ) {
      const nodes = ownNodes(node);
      const sleepless = !nodes.some((inner) => {
        return ts.isCallExpression(inner) && sleeps.has(calleeName(inner));
      });
      if (
        sleepless &&
        nodes.some(ts.isAwaitExpression) &&
        !nodes.some(ts.isYieldExpression) &&
        nodes.some((inner) => {
          return exitsConditionally(inner, node);
        }) &&
        !carriesState(nodes, declaredNames(nodes)) &&
        !readsItsCounter(node, nodes)
      ) {
        lines.push(
          sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return lines;
};

const testSources = () => {
  return fs
    .readdirSync(unitDir, { recursive: true })
    .map((file) => {
      return file.split(path.sep).join('/');
    })
    .filter((file) => {
      return SUITE_DIRS.test(file) && file.endsWith('.ts');
    })
    .sort();
};

const offendingSites = (file) => {
  const source = fs.readFileSync(path.join(unitDir, file), 'utf-8');
  return [
    ...localPollLoops({ file, source }),
    ...sleeplessPollLoops({ file, source }),
  ].map((line) => {
    return `${file}:${line}`;
  });
};

/** A source and the lines `sleeplessPollLoops` flags in it. */
const SLEEPLESS_CASES = [
  [
    'for (let i = 0; i < 3000; i += 1) {\n  if ((await reload(run)).status === "running") break;\n}',
    [1],
  ],
  [
    'const wait = async () => {\n  while (true) {\n    const rows = await read();\n    if (rows.length > 0) return rows;\n    await new Promise((r) => setImmediate(r));\n  }\n};',
    [2],
  ],
  [
    'let before;\nfor (let attempt = 0; attempt < 200; attempt += 1) {\n  before = await readTotals();\n  if (before.n > 0) break;\n}',
    [2],
  ],
  [
    'let cursor;\nfor (let i = 0; i < 50; i += 1) {\n  const res = await list(cursor);\n  if (!res.next) break;\n  cursor = res.next;\n}',
    [],
  ],
  [
    "let out = '';\nfor (;;) {\n  const chunk = await reader.read();\n  if (chunk.done) break;\n  out += chunk.value;\n}",
    [],
  ],
  [
    'for (let choice = 0; choice < n; choice += 1) {\n  if ((await call(choice)).isError) break;\n}',
    [],
  ],
  [
    'for (let i = 0; i < 3; i += 1) {\n  for (const x of await list()) { if (x) break; }\n}',
    [],
  ],
  [
    'async function* frames() {\n  for (;;) {\n    await next();\n    if (q.done) return;\n    yield q.shift();\n  }\n}',
    [],
  ],
];

describe('one poll helper for the server test suites', () => {
  test('the detector flags a sleep in a loop, inline or wrapped', () => {
    const flagged = (source) => {
      return localPollLoops({ file: 'x.ts', source });
    };
    assert.deepEqual(
      flagged('for (;;) { await new Promise((r) => { setTimeout(r, 1); }); }'),
      [1]
    );
    assert.deepEqual(
      flagged(
        'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\nwhile (x) { await sleep(5); }'
      ),
      [2]
    );
    assert.deepEqual(
      flagged(
        "import { setTimeout as delay } from 'node:timers/promises';\ndo { await delay(5); } while (x);"
      ),
      [2]
    );
    assert.deepEqual(
      flagged('await new Promise((r) => setTimeout(r, 5));'),
      []
    );
    assert.deepEqual(
      flagged(
        'for (const c of cases) { test(c, async () => { await new Promise((r) => setTimeout(r, 5)); }); }'
      ),
      []
    );
  });

  test('the detector flags a sleepless loop that re-reads until it exits', () => {
    for (const [source, lines] of SLEEPLESS_CASES) {
      assert.deepEqual(sleeplessPollLoops({ file: 'x.ts', source }), lines);
    }
  });

  test('no test file polls in a loop of its own', () => {
    const offenders = testSources()
      .filter((file) => {
        return file !== HELPER;
      })
      .flatMap(offendingSites);
    assert.deepEqual(
      offenders,
      [],
      `poll through \`${HELPER}\` instead of a local loop`
    );
  });
});
