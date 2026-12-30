import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const CHOKEPOINT = 'lib/generationTrace.ts';

/** Modules that find a trace by public id without naming its project, and why. */
const UNSCOPED_LOOKUPS = {
  // `findJoinableTrace` reads the row to refuse another project's.
  [CHOKEPOINT]: 1,
  // `isActorsTrace` narrows to an actor's own, which are its project's.
  'lib/traceActor.ts': 1,
  // `listTraces` narrows by the caller's project scope, spread into `where`.
  'lib/traces.ts': 1,
};

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .sort();

/** The argument text of every `db.Trace.<method>(…)` call in `source`. */
const traceCalls = (source) => {
  const calls = [];
  for (const match of source.matchAll(/\bdb\.Trace\.\w+\(/g)) {
    let depth = 1;
    let end = match.index + match[0].length;
    while (depth > 0 && end < source.length) {
      if (source[end] === '(') depth += 1;
      if (source[end] === ')') depth -= 1;
      end += 1;
    }
    calls.push(source.slice(match.index, end));
  }
  return calls;
};

/** The parameter list of `export const <name> = async (args: { … })`. */
const parametersOf = (file, name) => {
  const source = code(file);
  const start = source.search(new RegExp(`export const ${name} = async \\(`));
  assert.notEqual(start, -1, `${file} exports async ${name}`);
  return source.slice(start, source.indexOf('=>', start));
};

/**
 * Trace ids are unique across projects: a write finds the trace it joins or
 * links under within its project, through `lib/generationTrace.ts`.
 */
describe('trace lookup chokepoint', () => {
  test('a lookup by public id names the project, but where listed', () => {
    const unscoped = {};
    for (const file of sourceFiles) {
      const count = traceCalls(code(file)).filter((call) => {
        return /\bpublicId\b/.test(call) && !/\bprojectId\b/.test(call);
      }).length;
      if (count > 0) unscoped[file] = count;
    }
    assert.deepEqual(unscoped, UNSCOPED_LOOKUPS);
  });

  test('the trace lookups take a required project', () => {
    for (const name of ['findJoinableTrace', 'findTraceDbId']) {
      assert.match(parametersOf(CHOKEPOINT, name), /\bprojectId: number;/);
    }
  });

  test('the scan sees a lookup that names no project', () => {
    const calls = traceCalls(
      'db.Trace.findOne({ where: { publicId: f(x) } }); db.Trace.count({ where: { projectId } })'
    );
    assert.equal(calls.length, 2);
    assert.match(calls[0], /publicId/);
    assert.doesNotMatch(calls[0], /projectId/);
  });
});
