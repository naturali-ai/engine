import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * A resource created under a formation carries its operator system tags on
 * every create path: a formation apply creates through
 * `formationsResourceHandlers.ts`, which stamps what it creates, and every
 * task is inserted by `lib/tasks.ts`, which stamps the workflow's keys.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const serverSrc = path.join(repoRoot, 'packages/server/src');
const handlersFile = path.join(serverSrc, 'lib/formationsResourceHandlers.ts');
const tasksFile = path.join(serverSrc, 'lib/tasks.ts');

const sourceFiles = (dir) => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
};

const filesMatching = (pattern) => {
  return sourceFiles(serverSrc)
    .filter((file) => {
      return pattern.test(fs.readFileSync(file, 'utf8'));
    })
    .map((file) => {
      return path.relative(repoRoot, file);
    });
};

/** The body of `export const <name> = async (...) => { ... };`. */
const functionBody = (source, name) => {
  const start = source.indexOf(`export const ${name} = `);
  assert.notEqual(start, -1, `${name} is not exported`);
  const end = source.indexOf('\n};\n', start);
  return source.slice(start, end);
};

test('a formation module creates or updates only through the resource handlers', () => {
  assert.deepEqual(
    filesMatching(/\b\w*[fF]ormationModule\.(create|update)\(/),
    [path.relative(repoRoot, handlersFile)]
  );
});

test('every resource handler that can create stamps the formation system tags', () => {
  const source = fs.readFileSync(handlersFile, 'utf8');
  for (const name of ['applyCreateResource', 'applyUpdateResource']) {
    const body = functionBody(source, name);
    const write = body.search(/formationModule\.(create|update)\(/);
    const stamp = body.indexOf('stampFormationSystemTags(');
    assert.ok(write !== -1, `${name} writes through no module`);
    assert.ok(stamp > write, `${name} never stamps after its write`);
  }
});

test('a task is inserted only by lib/tasks.ts, inheriting its workflow keys', () => {
  assert.deepEqual(filesMatching(/\bdb\.Task\.(create|bulkCreate)\(/), [
    path.relative(repoRoot, tasksFile),
  ]);
  const source = fs.readFileSync(tasksFile, 'utf8');
  const insert = source.slice(source.indexOf('db.Task.create('));
  assert.match(
    insert.slice(0, insert.indexOf('{ transaction')),
    /systemTags: taskSystemTags\(\{ workflow, args \}\)/
  );
  assert.match(
    source,
    /const taskSystemTags = [^]*?stamped: inheritedSystemTags\(args\.workflow\.systemTags\)/
  );
});
