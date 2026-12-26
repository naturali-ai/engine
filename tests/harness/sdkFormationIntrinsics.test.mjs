import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

/**
 * `@naturali/engine-sdk` ships the server's `lib/formationIntrinsics.ts`
 * verbatim, so a client recognises exactly the template values a deploy
 * substitutes.
 */

const MODULE = 'formationIntrinsics.ts';

const read = (relativePath) => {
  return fs.readFileSync(new URL(`../../${relativePath}`, import.meta.url), {
    encoding: 'utf8',
  });
};

const intrinsics = await import(
  new URL(`../../packages/server/src/lib/${MODULE}`, import.meta.url).href
);

const sdkEntry = read('packages/sdk/src/index.ts');

const serverSources = () => {
  return fs
    .readdirSync(new URL('../../packages/server/src', import.meta.url), {
      recursive: true,
    })
    .filter((entry) => {
      return entry.endsWith('.ts') && !entry.endsWith(MODULE);
    })
    .map((entry) => {
      return `packages/server/src/${entry}`;
    });
};

describe('SDK formation intrinsics export', () => {
  test('the server module imports nothing, so a verbatim copy compiles', () => {
    assert.doesNotMatch(read(`packages/server/src/lib/${MODULE}`), /^import /m);
  });

  test('the SDK generate step copies it', () => {
    const generate = read('packages/sdk/scripts/generate.ts');
    assert.match(
      generate,
      /SERVER_MODULES = \[[^\]]*'\.\.\/\.\.\/server\/src\/lib\/formationIntrinsics\.ts'[^\]]*\]/
    );
  });

  test('the SDK build reruns when it changes', () => {
    const { inputs } = JSON.parse(read('turbo.json')).tasks[
      '@naturali/engine-sdk#build'
    ];
    assert.ok(inputs.includes(`../server/src/lib/${MODULE}`));
  });

  test('the entry point exports every value and the grammar types', () => {
    const match = sdkEntry.match(
      /export \{([^}]*)\} from '\.\/generated\/formationIntrinsics\.js'/
    );
    const exported = (match?.[1] ?? '')
      .split(',')
      .map((name) => {
        return name.trim();
      })
      .filter(Boolean);
    const values = exported.filter((name) => {
      return !name.startsWith('type ');
    });
    assert.deepEqual(values.sort(), Object.keys(intrinsics).sort());
    for (const type of ['FormationExpression', 'IntrinsicKind']) {
      assert.ok(exported.includes(`type ${type}`), type);
    }
  });

  test('recognises each key, and nothing else, as an intrinsic', () => {
    for (const kind of intrinsics.INTRINSIC_KINDS) {
      assert.equal(intrinsics.intrinsicKind({ [kind]: 'A' }), kind);
      assert.equal(intrinsics.isFormationExpression({ [kind]: 'A' }), true);
      assert.equal(intrinsics.intrinsicKind({ [kind]: 1 }), null);
      assert.equal(intrinsics.intrinsicKind({ [kind]: 'A', x: 'B' }), null);
    }
    for (const literal of ['ref', null, ['A'], { other: 'A' }, {}]) {
      assert.equal(intrinsics.isFormationExpression(literal), false);
    }
  });

  test('no other server source lists the intrinsic keys', () => {
    const list = /'ref',\s*'srn',\s*'param',\s*'sub',\s*'ref_attr'/;
    const copies = serverSources().filter((file) => {
      return list.test(read(file));
    });
    assert.deepEqual(copies, []);
  });
});
