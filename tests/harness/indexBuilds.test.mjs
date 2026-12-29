import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  lexicalContentIndex,
  taskLexicalIndex,
} from '../../packages/postgresdb/src/utils/lexicalIndex.ts';
import {
  filesInRelease,
  git,
  isTagPushed,
  newestTaggedVersion,
  publishedVersions,
  releaseTag,
} from './releaseTags.mjs';
import { parseSource, ts } from './typescript.mjs';

/**
 * Schema sync builds an index a model declares with a plain `CREATE INDEX`,
 * which holds the table's writers for the whole build. An index new on a table
 * the latest release has is built first by a migration, through
 * `buildIndexConcurrently` (`migrations/indexBuild.ts`), so sync finds it.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const MODELS_DIR = 'packages/postgresdb/src/models';
const MIGRATIONS_DIR = 'packages/postgresdb/src/migrations';
const CONCURRENT_BUILD = 'buildIndexConcurrently(';

/** Index name → why sync may build it with writers held. */
const BLOCKING_BUILDS = new Map();

/** The helpers a model's `indexes` calls, by name. */
const INDEX_HELPERS = { lexicalContentIndex, taskLexicalIndex };

const literalArgs = (call, file) => {
  const [argument] = call.arguments;
  if (!argument) return undefined;
  assert.ok(
    ts.isObjectLiteralExpression(argument),
    `${file}: an index helper takes one object literal`
  );
  return Object.fromEntries(
    argument.properties.map((property) => {
      assert.ok(
        ts.isPropertyAssignment(property) &&
          ts.isStringLiteral(property.initializer),
        `${file}: an index helper's arguments are string literals`
      );
      return [property.name.text, property.initializer.text];
    })
  );
};

/** The name of one `indexes` entry; one nothing here can name fails closed. */
const indexName = (element, file) => {
  if (ts.isObjectLiteralExpression(element)) {
    const name = element.properties.find((property) => {
      return ts.isPropertyAssignment(property) && property.name.text === 'name';
    });
    assert.ok(
      name && ts.isStringLiteral(name.initializer),
      `${file}: an index without a literal name`
    );
    return name.initializer.text;
  }
  if (ts.isCallExpression(element) && ts.isIdentifier(element.expression)) {
    const helper = INDEX_HELPERS[element.expression.text];
    assert.ok(helper, `${file}: unknown index helper`);
    return helper(literalArgs(element, file)).name;
  }
  assert.fail(`${file}: an index entry this check cannot name`);
};

const propertyOf = (literal, key) => {
  return literal.properties.find((property) => {
    return ts.isPropertyAssignment(property) && property.name.text === key;
  })?.initializer;
};

/** Table → the index names its `@Table({ tableName, indexes })` declares. */
export const declaredIndexes = (sources) => {
  const tables = new Map();
  for (const { file, source } of sources) {
    const tree = parseSource({ file, source });
    const visit = (node) => {
      if (
        ts.isDecorator(node) &&
        ts.isCallExpression(node.expression) &&
        node.expression.expression.getText(tree) === 'Table'
      ) {
        const [options] = node.expression.arguments;
        const table = propertyOf(options, 'tableName');
        assert.ok(table && ts.isStringLiteral(table), `${file}: no tableName`);
        const indexes = propertyOf(options, 'indexes');
        tables.set(
          table.text,
          new Set(
            (indexes?.elements ?? []).map((element) => {
              return indexName(element, file);
            })
          )
        );
      }
      node.forEachChild(visit);
    };
    visit(tree);
  }
  return tables;
};

/**
 * Indexes new on a table the release has that no migration builds
 * concurrently and `blocking` does not list.
 */
export const blockingIndexBuilds = (args) => {
  const builders = args.migrations.filter((source) => {
    return source.includes(CONCURRENT_BUILD);
  });
  const problems = [];
  for (const [table, names] of args.current) {
    const released = args.released.get(table);
    if (!released) continue;
    for (const name of names) {
      if (released.has(name) || args.blocking.has(name)) continue;
      const built = builders.some((source) => {
        return source.includes(`'${name}'`);
      });
      if (!built) problems.push(`${table}: ${name}`);
    }
  }
  return problems;
};

const sourcesOf = (files, read) => {
  return files
    .filter((file) => {
      return file.endsWith('.ts') && !file.endsWith('/index.ts');
    })
    .map((file) => {
      return { file, source: read(file) };
    });
};

const currentModels = () => {
  return sourcesOf(
    fs.readdirSync(path.join(repoRoot, MODELS_DIR)).map((file) => {
      return `${MODELS_DIR}/${file}`;
    }),
    (file) => {
      return fs.readFileSync(path.join(repoRoot, file), 'utf8');
    }
  );
};

const releasedModels = (version) => {
  const tag = releaseTag(version);
  return sourcesOf(
    filesInRelease({ version, directory: MODELS_DIR }),
    (file) => {
      return git(['show', `${tag}:${file}`]);
    }
  );
};

const migrationSources = () => {
  const directory = path.join(repoRoot, MIGRATIONS_DIR);
  return fs.readdirSync(directory).map((file) => {
    return fs.readFileSync(path.join(directory, file), 'utf8');
  });
};

describe('an index new on an existing table is built concurrently', () => {
  const current = declaredIndexes(currentModels());

  test('the scan reads every model and its helpers', () => {
    assert.ok(current.get('generations')?.has('generations_public_id_unique'));
    assert.ok(
      current
        .get('document_chunks')
        ?.has('document_chunks_content_lexical_gin_idx')
    );
    assert.ok(current.get('tasks')?.has('tasks_search_lexical_gin_idx'));
  });

  test('every one since the latest release is built by a migration', () => {
    const latest = newestTaggedVersion({
      versions: publishedVersions(),
      isTagged: isTagPushed,
    });
    assert.deepEqual(
      blockingIndexBuilds({
        current,
        released: declaredIndexes(releasedModels(latest)),
        migrations: migrationSources(),
        blocking: BLOCKING_BUILDS,
      }),
      [],
      `build each in a migration with ${CONCURRENT_BUILD}name) from migrations/indexBuild.ts, or list it in BLOCKING_BUILDS with why it may block`
    );
  });

  test('every listed blocking build names a declared index', () => {
    const declared = new Set(
      [...current.values()].flatMap((names) => {
        return [...names];
      })
    );
    assert.deepEqual(
      [...BLOCKING_BUILDS.keys()].filter((name) => {
        return !declared.has(name);
      }),
      []
    );
  });
});

describe('blocking index build checks on fixtures', () => {
  const released = new Map([['runs', new Set(['runs_public_id_unique'])]]);
  const current = new Map([
    ['runs', new Set(['runs_public_id_unique', 'runs_actor_id_idx'])],
    ['tickets', new Set(['tickets_actor_id_idx'])],
  ]);

  test('an index new on an existing table that no migration builds fails', () => {
    assert.deepEqual(
      blockingIndexBuilds({
        current,
        released,
        migrations: ['CREATE INDEX runs_actor_id_idx ON runs (actor_id)'],
        blocking: new Map(),
      }),
      ['runs: runs_actor_id_idx']
    );
  });

  test('a concurrent build or a listed reason passes; a new table needs neither', () => {
    const built = `const INDEX = 'runs_actor_id_idx';\nawait buildIndexConcurrently({ context, name: INDEX });`;
    for (const args of [
      { migrations: [built], blocking: new Map() },
      {
        migrations: [],
        blocking: new Map([['runs_actor_id_idx', 'reason']]),
      },
    ]) {
      assert.deepEqual(blockingIndexBuilds({ current, released, ...args }), []);
    }
  });

  test('the models parse into their tables and index names', () => {
    const source = `@Table({
      tableName: 'runs',
      indexes: [
        { name: 'runs_actor_id_idx', fields: ['actor_id'] },
        lexicalContentIndex({ table: 'runs' }),
      ],
    })
    export class Run extends Model {}`;
    assert.deepEqual(
      declaredIndexes([{ file: 'Run.ts', source }]),
      new Map([
        [
          'runs',
          new Set(['runs_actor_id_idx', 'runs_content_lexical_gin_idx']),
        ],
      ])
    );
  });

  test('an entry the check cannot name fails closed', () => {
    const source = `@Table({ tableName: 'runs', indexes: [...shared] })
    export class Run extends Model {}`;
    assert.throws(() => {
      declaredIndexes([{ file: 'Run.ts', source }]);
    }, /cannot name/);
  });
});
