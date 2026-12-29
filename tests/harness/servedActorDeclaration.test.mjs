import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  actorNamingOperations,
  namesStoredContent,
  takesActor,
} from './actorNamingOperations.mjs';
import {
  SERVED_ACTOR_EXTENSION,
  specOperations,
} from './servedActorOperations.mjs';
import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const VALUES = ['own', 'shared', 'refused'];

const read = (file) => {
  return fs.readFileSync(path.join(repoRoot, file), 'utf-8');
};

const operations = specOperations();

const declared = (value) => {
  return operations.filter(({ operation }) => {
    return operation[SERVED_ACTOR_EXTENSION] === value;
  });
};

/** The model a resource type's rows are, where the name does not say. */
const MODEL_OF = {
  activity: 'ActivityEntry',
  audit: 'AuditEntry',
  chain: 'GenerationChain',
  exception: 'ExceptionItem',
  supervision_kind: 'SupervisionKindVersion',
  usage: 'UsageEvent',
};

/** Resource types that name no stored row. */
const NO_MODEL = ['embedding', 'iam_principal', 'iam_token'];

/** Shared operations on rows naming an actor, or on stored content. */
const NAMES_AN_ACTOR = {
  'GET /actor-issuer': 'answers how the project signs for its actors',
};
const WRITES_CONTENT =
  "writes the project's own content, never under `/.system/`";
const STORED_CONTENT = {
  'POST /documents': WRITES_CONTENT,
  'POST /files': WRITES_CONTENT,
  'POST /files/presigned-url': WRITES_CONTENT,
  'POST /files/upload': WRITES_CONTENT,
  'POST /files/upload/base64': WRITES_CONTENT,
};

const CONFIGURES =
  'stores the ids; a turn or a search reads them for whom it serves';
/** Shared operations whose body names a stored document or file. */
const NAMES_STORED_CONTENT = {
  'PATCH /agents/:agent_id': CONFIGURES,
  'PATCH /playbooks/:playbook_id': CONFIGURES,
  'POST /agents': CONFIGURES,
  'POST /playbooks': CONFIGURES,
  'POST /playbooks/validate': CONFIGURES,
  'PUT /agents/:agent_id': CONFIGURES,
};

const models = 'packages/postgresdb/src/models';

const modelOf = (resourceType) => {
  return (
    MODEL_OF[resourceType] ??
    resourceType.replace(/(?:^|_)(\w)/g, (_, letter) => {
      return letter.toUpperCase();
    })
  );
};

/** Whether the rows an operation acts on are an actor, or name one. */
const modelReachesActor = ({ operation, route }) => {
  const type = operation['x-iam-resource-type'];
  if (type === undefined || NO_MODEL.includes(type)) return false;
  const file = `${models}/${modelOf(type)}.ts`;
  assert.ok(
    fs.existsSync(path.join(repoRoot, file)),
    `${route}: no model for ${type}; name it in MODEL_OF or NO_MODEL`
  );
  return (
    type === 'actor' ||
    /declare \w*[aA]ctor(Public)?Id\b/.test(stripComments(read(file)))
  );
};

/** Whether it acts on files or documents: the engine writes people's there. */
const isStoredContent = ({ operation }) => {
  return ['document', 'file'].includes(operation['x-iam-resource-type']);
};

const routesOf = (found) => {
  return found
    .map(({ route }) => {
      return route;
    })
    .sort();
};

/**
 * Every operation states how it confines a request serving an actor, in
 * `x-naturali-engine-served-actor`: `own` (of people's items, that actor's
 * only), `shared`
 * (project configuration, no person's data) or `refused`
 * (`middleware/servedActor.ts` answers `403`).
 */
describe('served actor declaration', () => {
  test('every operation states how it confines a served actor', () => {
    const undeclared = operations.filter(({ operation }) => {
      return !VALUES.includes(operation[SERVED_ACTOR_EXTENSION]);
    });
    assert.deepEqual(routesOf(undeclared), []);
  });

  test('no shared operation takes or answers an actor', () => {
    const naming = actorNamingOperations();
    const found = declared('shared').filter((each) => {
      return takesActor(each) || naming.includes(each.route);
    });
    assert.deepEqual(routesOf(found), []);
  });

  test('no shared operation acts on rows naming an actor', () => {
    const found = declared('shared').filter((each) => {
      return !isStoredContent(each) && modelReachesActor(each);
    });
    assert.deepEqual(routesOf(found), Object.keys(NAMES_AN_ACTOR));
  });

  test('no shared operation reads a stored file or document', () => {
    const found = declared('shared').filter(isStoredContent);
    assert.deepEqual(routesOf(found), Object.keys(STORED_CONTENT));
  });

  test('no shared operation answers the content of what its body names', () => {
    const found = declared('shared').filter(namesStoredContent);
    assert.deepEqual(routesOf(found), Object.keys(NAMES_STORED_CONTENT));
  });
});

describe('served actor scenarios', () => {
  const source = read(
    'packages/server/tests/unit/fixtures/servedActorScenarios.ts'
  );
  const table = source.slice(source.indexOf('export const SCENARIOS'));
  const covered = [...table.matchAll(/^ {2}(\w+):/gm)].map((match) => {
    return match[1];
  });
  const own = declared('own').map(({ operation }) => {
    return operation.operationId;
  });

  test("every own operation is driven on another actor's item", () => {
    assert.deepEqual(
      covered.sort(),
      own.sort(),
      'add a scenario to packages/server/tests/unit/fixtures/servedActorScenarios.ts'
    );
  });
});
