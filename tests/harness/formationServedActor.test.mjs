import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SERVED_ACTOR_EXTENSION,
  specOperations,
  specs,
} from './servedActorOperations.mjs';
import { stripComments } from './sourceText.mjs';

const serverRoot = fileURLToPath(
  new URL('../../packages/server', import.meta.url)
);
const libDir = path.join(serverRoot, 'src/lib');

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(libDir, file), 'utf-8'));
};

/** Types an `own` and a `shared` operation both write, each with the reason. */
const WRITTEN_BOTH_WAYS = {
  dataset_item: "`from-generation` reads a generation, which is an actor's",
  document:
    'a deploy writes the documents it created, and `/.system/` is refused on a write',
  file: 'a deploy writes the files it created, and `/.system/` is refused on a write',
};

const confinementsOf = (action) => {
  return specOperations()
    .filter(({ operation }) => {
      return operation['x-iam-action'] === action;
    })
    .map(({ operation }) => {
      return operation[SERVED_ACTOR_EXTENSION];
    });
};

/**
 * Every built-in type: the `namesActor` its module declares, if any, and how
 * the operations its create, update and delete stand for confine a served actor.
 */
const modules = Object.fromEntries(
  fs
    .readdirSync(path.join(libDir, 'formation-modules'))
    .filter((file) => {
      return (
        file.endsWith('FormationModule.ts') &&
        !['defineFormationModule.ts', 'registeredFormationModule.ts'].includes(
          file
        )
      );
    })
    .map((file) => {
      const source = code(`formation-modules/${file}`);
      const [, type] = source.match(/\bresourceType: '(\w+)'/);
      const owned = source.match(
        /\bactorOwned: \{\s*namesActor: (true|false),\s*ownerOf:/
      );
      const actions = [
        ...source.matchAll(/^ {4}(?:create|update|delete): '([\w-]+:\w+)'/gm),
      ].map(([, action]) => {
        return action;
      });
      assert.ok(actions.length >= 2, `${type}: its actions are not found`);
      for (const action of actions) {
        assert.ok(confinementsOf(action).length > 0, `${action}: no operation`);
      }
      return [
        type,
        {
          namesActor: owned ? owned[1] === 'true' : null,
          confinements: [...new Set(actions.flatMap(confinementsOf))].sort(),
        },
      ];
    })
);

const typesWhere = (matches) => {
  return Object.keys(modules)
    .filter((type) => {
      return matches(modules[type]);
    })
    .sort();
};

const { schemas } = specs['formations.yaml'].components;

/** The type a `<Type>ResourceProperties` schema declares. */
const typeOf = (schemaName) => {
  return schemaName
    .replace(/ResourceProperties$/, '')
    .replace(/(?!^)([A-Z])/g, '_$1')
    .toLowerCase();
};

/** The body of `const <name> =` up to its closing `};`. */
const definition = (file, name) => {
  const source = code(file);
  const start = source.indexOf(`const ${name} = `);
  assert.notEqual(start, -1, `${name} is not defined in ${file}`);
  return source.slice(start, source.indexOf('\n};', start));
};

const libFiles = fs.readdirSync(libDir).filter((file) => {
  return file.endsWith('.ts');
});

const filesWith = (pattern) => {
  return libFiles.filter((file) => {
    return pattern.test(code(file));
  });
};

/** A type is held as its own operations are, so the two cannot drift. */
describe('the actor a formation resource belongs to', () => {
  test('a type whose operations are all own says whose a resource is', () => {
    assert.deepEqual(
      typesWhere(({ namesActor }) => {
        return namesActor !== null;
      }),
      typesWhere(({ confinements }) => {
        return confinements.join() === 'own';
      })
    );
  });

  test('a type partly own is named, with the reason', () => {
    assert.deepEqual(
      typesWhere(({ confinements }) => {
        return confinements.length > 1;
      }),
      Object.keys(WRITTEN_BOTH_WAYS)
    );
  });

  test('a type with a refused operation is refused, by its declaration', () => {
    assert.deepEqual(
      typesWhere(({ confinements }) => {
        return confinements.includes('refused');
      }),
      ['actor_auth_static_code']
    );
    const file = 'formationServedActor.ts';
    assert.match(
      definition(file, 'closedToServed'),
      /\[create, update, remove\]\.some\([\s\S]*\blistActionConfinements\(action\)/
    );
    assert.match(
      definition(file, 'mayReachResource'),
      /=> \{\s*if \(isClosed\(args\)\) return false;/
    );
    for (const name of ['assertServedResource', 'assertServedDeclaration']) {
      assert.match(definition(file, name), /=> \{\s*assertOpen\(args\);/);
    }
  });

  test('a registered type is refused unless its registration opens it', () => {
    assert.match(
      definition('formationServedActor.ts', 'closedToServed'),
      /=> \{\s*if \('operatorRegistered' in authorization\) \{\s*return authorization\.servedActor !== 'shared';\s*\}/
    );
    assert.match(
      code('formation-modules/registeredFormationModule.ts'),
      /\bauthorization: \{\s*operatorRegistered: true,\s*servedActor: registration\.servedActor,\s*\}/
    );
    const config = 'formationResourceTypeConfig.ts';
    assert.match(
      definition(config, 'parseServedActor'),
      /if \(value === undefined\) return 'refused';/
    );
    assert.match(
      definition(config, 'parseEntry'),
      /\bservedActor: parseServedActor\(\{ value: entry\.served_actor,/
    );
  });

  test('a type taking an actor_id is held to the one it names', () => {
    const naming = Object.entries(schemas)
      .filter(([name, schema]) => {
        return (
          name.endsWith('ResourceProperties') && schema.properties?.actor_id
        );
      })
      .map(([name]) => {
        return typeOf(name);
      });
    assert.ok(naming.length > 0);
    assert.deepEqual(
      naming.filter((type) => {
        return modules[type]?.namesActor !== true;
      }),
      []
    );
  });
});

/** Every write and read of a deploy asks, and asks before it applies. */
describe('a deploy serving an actor', () => {
  test('each write of a resource is held to it', () => {
    const handlers = 'formationsResourceHandlers.ts';
    assert.match(
      definition(handlers, 'applyCreateResource'),
      /\bawait assertServedDeclaration\([\s\S]*formationModule\.create\(/
    );
    assert.match(
      definition(handlers, 'applyUpdateResource'),
      /\bawait assertServedResource\([\s\S]*\bawait assertServedDeclaration\([\s\S]*formationModule\.update\(/
    );
    assert.match(
      definition(handlers, 'applyDeleteResource'),
      /if \(!args\.createdHere\) \{\s*await assertServedResource\([\s\S]*formationModule\.delete\(/
    );
    assert.deepEqual(
      filesWith(/\b(formationModule|mod|module)\.(create|update|delete)\(/),
      [handlers]
    );
  });

  test('only the unwind of a failed deploy deletes as its own', () => {
    assert.deepEqual(filesWith(/\bcreatedHere: true\b/), [
      'formationsRollback.ts',
    ]);
  });

  test('a live read is of what it may reach', () => {
    assert.deepEqual(filesWith(/\b(formationModule|mod|module)\.read\(/), [
      'formationsPlanHelpers.ts',
    ]);
    assert.match(
      definition('formationsPlanHelpers.ts', 'readLive'),
      /\bmayReachResource\([\s\S]*\bmodule\.read\(/
    );
  });

  test('a formation, an operation and a plan answer only what it may read', () => {
    const mapping = 'formationsMapping.ts';
    assert.deepEqual(filesWith(/\btoMappedFormation\b/), [mapping]);
    assert.equal(code(mapping).split('toMappedFormation(').length - 1, 1);
    assert.match(
      definition(mapping, 'mapFormation'),
      /\bmaskFormation\([\s\S]*\btoMappedFormation\(/
    );
    assert.deepEqual(filesWith(/\.map\(formationEventToWire\)/), [mapping]);
    assert.match(
      definition(mapping, 'mapFormationOperation'),
      /\breturn maskOperation\(/
    );
    assert.match(
      definition('formationsPlan.ts', 'planFormation'),
      /\breturn maskPlanOf\([^;]*;\s*$/
    );
  });

  test('every deploy, plan and teardown asks before it reads or writes', () => {
    for (const [file, name, asks] of [
      [
        'formationsUpdateAuthorization.ts',
        'authorizeFormationApply',
        /\bawait assertServedApply\(/,
      ],
      [
        'formationsPlan.ts',
        'planFormation',
        /\bawait assertServedApply\([\s\S]*\bplanDeclaredChanges\([\s\S]*\bcomputeOrphanedPlanChanges\(/,
      ],
      [
        'formationsTeardown.ts',
        'prepareTeardown',
        /\bawait assertServedTeardown\([\s\S]*\bcollectDeletionBlockers\(/,
      ],
    ]) {
      assert.match(definition(file, name), asks, name);
    }
  });
});
