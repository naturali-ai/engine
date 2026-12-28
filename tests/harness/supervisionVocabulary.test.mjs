import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseSource, ts } from './typescript.mjs';

const packagesDir = fileURLToPath(new URL('../../packages', import.meta.url));
const { load } = createRequire(path.join(packagesDir, 'server/package.json'))(
  'js-yaml'
);

const schemasOf = (name) => {
  const file = `server/src/rest/openapi/v1/${name}.yaml`;
  return load(fs.readFileSync(path.join(packagesDir, file), 'utf-8')).components
    .schemas;
};

const schemas = schemasOf('supervisions');

const textsOf = (node) => {
  const texts = ts.isStringLiteralLikeNode(node) ? [node.text] : [];
  node.forEachChild((child) => {
    texts.push(...textsOf(child));
  });
  return texts;
};

const keysOf = (node) => {
  return node.expression.properties.map((property) => {
    return property.name.text;
  });
};

/** What the one type, property or constant called `name` is made of. */
const wordsOf = ({ file, name, read = textsOf }) => {
  const source = fs.readFileSync(
    path.join(packagesDir, 'control/src', file),
    'utf-8'
  );
  const found = [];
  const visit = (node) => {
    const isNamed =
      (ts.isTypeAliasDeclaration(node) ||
        ts.isPropertyAssignment(node) ||
        ts.isVariableDeclaration(node)) &&
      node.name.text === name;
    if (isNamed) found.push(read(node.type ?? node.initializer));
    else node.forEachChild(visit);
  };
  visit(parseSource({ file, source }));
  assert.equal(found.length, 1, `${file} says ${name} once`);
  assert.ok(found[0].length > 0, 'it moved: point this test at it');
  return found[0].sort();
};

const CORE = {
  close: { file: 'kind/authorize.ts', name: 'CLOSE' },
  divergence: { file: 'audit/audit.ts', name: 'DivergenceReason' },
  effect: { file: 'kind/types.ts', name: 'Effect' },
  event: { file: 'kind/types.ts', name: 'event' },
  input: { file: 'supervision/inputs.ts', name: 'InputStatus' },
  meaning: { file: 'kind/types.ts', name: 'meaning' },
  memory: { file: 'kind/types.ts', name: 'RESERVED_MEMORY' },
  // An object that `satisfies` a type: its keys are the statuses.
  status: { file: 'kind/machine.ts', name: 'CORE_STATUSES', read: keysOf },
};

const quotedIn = (description) => {
  return [...description.matchAll(/`([^`]+)`/g)].map(([, word]) => {
    return word;
  });
};

const eventTypeIn = (name) => {
  const { type } = schemas[name].properties.event.properties;
  return quotedIn(type.description);
};

const reasonsOf = ({ properties }) => {
  return properties.diverged.properties.reason.enum;
};

/** `own` is what the server says besides the core. */
const PUBLISHED = [
  { core: 'meaning', words: schemas.SupervisionMeaning.enum },
  { core: 'effect', words: schemas.SupervisionEffect.enum },
  {
    core: 'input',
    words:
      schemas.SupervisionPreview.properties.inputs.items.properties.status.enum,
  },
  {
    core: 'divergence',
    words: reasonsOf(schemas.SupervisionAudit),
    own: ['kind', 'supervision'],
  },
  {
    core: 'status',
    words: quotedIn(schemas.SupervisionDecision.properties.status.description),
  },
  ...['SubmitSupervisionEventRequest', 'PreviewSupervisionEventRequest'].map(
    (at) => {
      return { core: 'close', at, words: eventTypeIn(at) };
    }
  ),
];

for (const { core, words, own = [], at = 'the API' } of PUBLISHED) {
  test(`${at} publishes each ${CORE[core].name} of the core, and no other`, () => {
    assert.deepEqual(
      [...words].sort(),
      [...wordsOf(CORE[core]), ...own].sort()
    );
  });
}

/**
 * What the database compares with a text of the core, and the words of the core
 * it leaves to its `ELSE`: a new one is weighed here first.
 */
const FOLDED = {
  "value->>'class'": { core: 'event', others: ['actor'] },
  "decision->>'meaning'": { core: 'meaning', others: ['waits'] },
  "decision->>'effect'": {
    core: 'effect',
    others: ['acts', 'confirms', 'keeps'],
  },
  "written->'event'->>'type'": { core: 'close' },
  // Its event says that it is closed.
  status: { core: 'status', others: ['CLOSED'] },
  unnest: { core: 'memory' },
};

/**
 * Each text that the SQL compares with something, by what that is. What is in
 * capitals is a constant, or a name that Postgres gives.
 */
const comparedIn = (sql) => {
  const compared = {};
  const comparisons = sql.matchAll(
    /(?<!\w)([a-z][\w.>'-]*)(?: (?:=|<>|(?:NOT )?IN) \(?|\(ARRAY\[)('[^']*'(?:, '[^']*')*)/g
  );
  for (const [, what, texts] of comparisons) {
    compared[what] ??= new Set();
    for (const [, text] of texts.matchAll(/'([^']*)'/g)) {
      compared[what].add(text);
    }
  }
  return compared;
};

test('the database folds by the words of the core', () => {
  const compared = comparedIn(
    fs.readFileSync(
      path.join(packagesDir, 'postgresdb/src/rowInvariants.ts'),
      'utf-8'
    )
  );
  assert.deepEqual(Object.keys(compared).sort(), Object.keys(FOLDED).sort());
  for (const [what, { core, others = [] }] of Object.entries(FOLDED)) {
    assert.deepEqual(
      [...compared[what], ...others].sort(),
      wordsOf(CORE[core]),
      `${what} and ${CORE[core].name}`
    );
  }
});

test('a reading takes each subject and name that a supervision may watch', () => {
  const { subject, name } =
    schemasOf('observations').CreateObservationRequest.properties;
  const readIn = (file) => {
    return fs.readFileSync(path.join(packagesDir, file), 'utf-8');
  };
  const [, longest] = readIn('server/src/lib/supervisionCreate.ts').match(
    /const MAX_SUBJECT_LENGTH = (\d+);/
  );
  assert.equal(subject.maxLength, Number(longest));
  assert.ok(
    readIn('control/src/kind/format.ts').includes(
      `name: { type: 'string', pattern: '${name.pattern}' }`
    )
  );
});
