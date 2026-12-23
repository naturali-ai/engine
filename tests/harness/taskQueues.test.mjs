import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const libDir = path.join(repoRoot, 'packages/server/src/lib');

const sources = () => {
  return fs
    .readdirSync(libDir)
    .filter((entry) => {
      return entry.endsWith('.ts');
    })
    .map((entry) => {
      return {
        entry,
        text: fs.readFileSync(path.join(libDir, entry), 'utf-8'),
      };
    });
};

const parse = ({ entry, text }) => {
  return ts.createSourceFile(entry, text, ts.ScriptTarget.Latest, true);
};

const walk = (node, visit) => {
  visit(node);
  ts.forEachChild(node, (child) => {
    walk(child, visit);
  });
};

/** A run left in one of these goes on by itself; in any other it rests. */
const MOVING_STATUSES = new Set(["'queued'", "'running'", "'sleeping'"]);

const RUN_RECEIVER = /(^|\.)(OrchestrationRun|run|runRecord)$/;

const insideRestWrite = (node) => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (
      ts.isCallExpression(parent) &&
      parent.expression.getText() === 'writeRunAtRest'
    ) {
      return true;
    }
  }
  return false;
};

/** The object a call's first argument is, read through a local `const`. */
const valuesOf = ({ file, call }) => {
  const [argument] = call.arguments;
  if (!argument || !ts.isIdentifier(argument)) return argument;
  let found = argument;
  walk(file, (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText() === argument.text &&
      node.initializer &&
      node.pos < call.pos
    ) {
      found = node.initializer;
    }
  });
  return found;
};

const mayRest = (values) => {
  if (!values || !ts.isObjectLiteralExpression(values)) return false;
  return values.properties.some((property) => {
    return (
      property.name?.getText() === 'status' &&
      !MOVING_STATUSES.has(property.initializer?.getText())
    );
  });
};

/** Writes bringing a run to rest outside `writeRunAtRest`, as `file:line`. */
const looseRestWrites = (files) => {
  const found = [];
  for (const source of files) {
    if (!source.entry.startsWith('orchestration')) continue;
    const file = parse(source);
    walk(file, (node) => {
      if (
        !ts.isCallExpression(node) ||
        !ts.isPropertyAccessExpression(node.expression) ||
        node.expression.name.text !== 'update' ||
        !RUN_RECEIVER.test(node.expression.expression.getText()) ||
        !mayRest(valuesOf({ file, call: node })) ||
        insideRestWrite(node)
      ) {
        return;
      }
      const { line } = file.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${source.entry}:${line + 1}`);
    });
  }
  return found;
};

/**
 * Whether a file sets a deadline column, by assignment or on a create. The
 * module that queues the deadlines spends them, and is not one.
 */
const setsDeadline = ({ entry, text }) => {
  if (entry === 'tasksDeadlines.ts') return false;
  return /\.(stallDeadlineAt|holdUntil) =\s|\bstallDeadlineAt: (?!null|overdue)/.test(
    text
  );
};

const unscheduledDeadlineWriters = (files) => {
  return files
    .filter((source) => {
      return (
        setsDeadline(source) && !source.text.includes('scheduleTaskDeadlines({')
      );
    })
    .map(({ entry }) => {
      return entry;
    });
};

describe('what a task keeps on the queue', () => {
  test('every write bringing a run to rest releases the task waiting for it', () => {
    assert.deepEqual(looseRestWrites(sources()), []);
  });

  test('every file setting a task deadline queues it', () => {
    assert.deepEqual(unscheduledDeadlineWriters(sources()), []);
    assert.deepEqual(
      sources()
        .filter(setsDeadline)
        .map(({ entry }) => {
          return entry;
        })
        .sort(),
      ['tasks.ts', 'tasksHold.ts', 'tasksMigrate.ts', 'tasksTransition.ts']
    );
  });
});

describe('the checks on fixtures', () => {
  test('a settle outside the chokepoint is found, one inside and a moving one are not', () => {
    const entry = 'orchestrationFixture.ts';
    const loose = [
      "run.update({ status: 'failed' });",
      'const values = { status: runStatus };\nargs.run.update(values);',
      "db.OrchestrationRun.update({ status: 'awaiting_input' }, {});",
    ];
    for (const text of loose) {
      assert.equal(looseRestWrites([{ entry, text }]).length, 1, text);
    }
    const fine = [
      "run.update({ status: 'running' });",
      'run.update({ pauseReason: null });',
      "writeRunAtRest({ write: () => { return run.update({ status: 'failed' }); } });",
    ];
    for (const text of fine) {
      assert.deepEqual(looseRestWrites([{ entry, text }]), [], text);
    }
  });

  test('a deadline set and not queued is found', () => {
    assert.deepEqual(
      unscheduledDeadlineWriters([
        { entry: 'a.ts', text: 'task.holdUntil = until;' },
        {
          entry: 'b.ts',
          text: 'task.holdUntil = until; scheduleTaskDeadlines({ task });',
        },
      ]),
      ['a.ts']
    );
  });
});
