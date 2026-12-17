import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

/**
 * Deleting an actor removes everything that belongs to it
 * (`lib/actorDeletion.ts`). A model column naming an actor, by foreign key or
 * by name, must state its fate in `ACTOR_REFERENCES` (`lib/actorReferences.ts`), so a new
 * actor-owned kind cannot be left behind.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const modelsDir = path.join(repoRoot, 'packages/postgresdb/src/models');
const registry = path.join(
  repoRoot,
  'packages/server/src/lib/actorReferences.ts'
);

const FOREIGN_KEY =
  /@ForeignKey\(\(\)\s*=>\s*\{\s*return Actor;\s*\}\)\s*@Column\([\s\S]*?\)\s*declare (\w+)/g;
const NAMED = /declare (\w*[aA]ctor(?:Public)?Id)\b/g;

/** Each `Model.column` naming an actor. */
export const actorColumns = (modelSources) => {
  const columns = new Set();
  for (const [model, source] of Object.entries(modelSources)) {
    const code = stripComments(source);
    for (const pattern of [FOREIGN_KEY, NAMED]) {
      for (const match of code.matchAll(pattern)) {
        columns.add(`${model}.${match[1]}`);
      }
    }
  }
  return [...columns].sort();
};

/** The keys of `ACTOR_REFERENCES`. */
export const registeredColumns = (source) => {
  const body = stripComments(source).match(
    /export const ACTOR_REFERENCES[^=]*=\s*\{([\s\S]*?)\n\}/
  );
  assert.ok(body, 'ACTOR_REFERENCES is declared in lib/actorReferences.ts');
  return [...body[1].matchAll(/'(\w+\.\w+)':/g)]
    .map((match) => {
      return match[1];
    })
    .sort();
};

const modelSources = Object.fromEntries(
  fs
    .readdirSync(modelsDir)
    .filter((file) => {
      return file.endsWith('.ts') && file !== 'index.ts';
    })
    .map((file) => {
      return [
        file.replace(/\.ts$/, ''),
        fs.readFileSync(path.join(modelsDir, file), 'utf-8'),
      ];
    })
);

test('every model column naming an actor states its fate on actor delete', () => {
  assert.deepEqual(
    registeredColumns(fs.readFileSync(registry, 'utf-8')),
    actorColumns(modelSources)
  );
});

test('a new column naming an actor is found', () => {
  const found = actorColumns({
    Widget: `
      @ForeignKey(() => {
        return Actor;
      })
      @Column({ type: DataType.INTEGER, allowNull: true })
      declare ownerId: number | null;
    `,
    Gadget: 'declare holderActorId: string | null;',
  });
  assert.deepEqual(found, ['Gadget.holderActorId', 'Widget.ownerId']);
});
