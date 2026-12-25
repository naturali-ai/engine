import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse, propName } from './sourceBindings.mjs';
import { ts } from './typescript.mjs';

/**
 * A record carrying `system_tags` is checked with its bag: every model
 * declaring the column is a system-tagged record (`systemTaggedRecords.ts`,
 * or the collection item in `systemTagWrites.ts`), each takes the operator's
 * writes through a `system-tags` route, every check naming one by id passes
 * `systemTagBags`, one naming a `tagged` node passes its `tagBags` too, and
 * the formation pre-flight reads the bags of what it changes.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const modelsDir = path.join(repoRoot, 'packages/postgresdb/src/models');
const serverSrc = path.join(repoRoot, 'packages/server/src');
const recordsFile = path.join(serverSrc, 'lib/systemTaggedRecords.ts');
const writesFile = path.join(serverSrc, 'lib/systemTagWrites.ts');
const formationsRoute = path.join(serverSrc, 'rest/v1/formations.ts');
const registryFile = path.join(serverSrc, 'lib/srnRegistry.ts');
const STEP_READER = 'readStepTagBags';
const restSrc = path.join(serverSrc, 'rest/v1');

const CHECKS = new Set([
  'isAllowed',
  'requireAllowed',
  'isAllowedOnOrganization',
  'assertAllowedUnder',
]);

const walk = (node, visit) => {
  visit(node);
  node.forEachChild((child) => {
    return walk(child, visit);
  });
};

const calleeName = (call) => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
};

const sourceFiles = (dir) => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
};

const systemTaggedModels = () => {
  return fs
    .readdirSync(modelsDir)
    .filter((name) => {
      return /declare systemTags\b/.test(
        fs.readFileSync(path.join(modelsDir, name), 'utf8')
      );
    })
    .map((name) => {
      return name.replace(/\.ts$/, '');
    });
};

/** `{ <srn type>: db.<Model> }` entries of the registry. */
const registryEntries = (file) => {
  const entries = new Map();
  walk(parse(file), (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isPropertyAccessExpression(node.initializer) &&
      node.initializer.expression.getText() === 'db'
    ) {
      entries.set(node.initializer.name.text, propName(node));
    }
  });
  return entries;
};

const modelsNamedIn = (file) => {
  return [...fs.readFileSync(file, 'utf8').matchAll(/\bdb\.(\w+)/g)].map(
    (match) => {
      return match[1];
    }
  );
};

const systemTaggedTypes = () => {
  return new Set([...registryEntries(recordsFile).values(), 'collection_item']);
};

/** The `type` literal of a `projectSrn({ type, id })` naming one record. */
const namedRecordType = (node) => {
  if (!ts.isCallExpression(node) || calleeName(node) !== 'projectSrn') {
    return undefined;
  }
  const [arg] = node.arguments;
  if (!arg || !ts.isObjectLiteralExpression(arg)) return undefined;
  const names = new Map(
    arg.properties.map((prop) => {
      return [propName(prop), prop];
    })
  );
  const type = names.get('type');
  if (!names.has('id') || !type || !ts.isPropertyAssignment(type)) {
    return undefined;
  }
  return ts.isStringLiteralLikeNode(type.initializer)
    ? type.initializer.text
    : undefined;
};

const carriesBags = (object) => {
  return object.properties.some((prop) => {
    return ts.isSpreadAssignment(prop) || propName(prop) === 'systemTagBags';
  });
};

/** Checks naming a system-tagged record by id without its bag. */
const checksWithoutBags = () => {
  const tagged = systemTaggedTypes();
  const found = [];
  for (const file of sourceFiles(serverSrc)) {
    walk(parse(file), (node) => {
      if (!ts.isCallExpression(node) || !CHECKS.has(calleeName(node))) return;
      for (const arg of node.arguments) {
        walk(arg, (inner) => {
          if (!ts.isObjectLiteralExpression(inner)) return;
          const resource = inner.properties.find((prop) => {
            return propName(prop) === 'resource';
          });
          if (!resource || !ts.isPropertyAssignment(resource)) return;
          const type = namedRecordType(resource.initializer);
          if (type === undefined || !tagged.has(type) || carriesBags(inner)) {
            return;
          }
          const { line } = inner
            .getSourceFile()
            .getLineAndCharacterOfPosition(inner.getStart());
          found.push(`${path.relative(repoRoot, file)}:${line + 1} (${type})`);
        });
      }
    });
  }
  return found;
};

test('every model declaring systemTags is a system-tagged record', () => {
  const registered = new Set([
    ...registryEntries(recordsFile).keys(),
    ...modelsNamedIn(writesFile),
  ]);
  const missing = systemTaggedModels().filter((model) => {
    return !registered.has(model);
  });
  assert.deepEqual(missing, []);
});

/** The record types a `system-tags` route's `target` writes. */
const systemTagRouteTargets = () => {
  const targets = new Set();
  for (const file of sourceFiles(restSrc)) {
    walk(parse(file), (node) => {
      if (!ts.isPropertyAssignment(node) || propName(node) !== 'target') return;
      walk(node.initializer, (inner) => {
        if (!ts.isObjectLiteralExpression(inner)) return;
        const type = inner.properties.find((prop) => {
          return propName(prop) === 'type';
        });
        if (
          type &&
          ts.isPropertyAssignment(type) &&
          ts.isStringLiteralLikeNode(type.initializer)
        ) {
          targets.add(type.initializer.text);
        }
      });
    });
  }
  return targets;
};

test('every system-tagged record takes the operator writes through a system-tags route', () => {
  const targets = systemTagRouteTargets();
  const missing = [...systemTaggedTypes()].filter((type) => {
    return !targets.has(type);
  });
  assert.deepEqual(missing, []);
});

test('every check naming a system-tagged record by id passes its systemTagBags', () => {
  assert.deepEqual(checksWithoutBags(), []);
});

test('the formation pre-flight passes the bags of what it changes', () => {
  const passes = [];
  walk(parse(formationsRoute), (node) => {
    if (!ts.isCallExpression(node) || calleeName(node) !== 'isAllowed') return;
    const [arg] = node.arguments;
    if (!arg || !ts.isObjectLiteralExpression(arg)) return;
    const reads = arg.properties.some((prop) => {
      return (
        ts.isSpreadAssignment(prop) &&
        new RegExp(`\\b${STEP_READER}\\(`).test(prop.getText())
      );
    });
    if (reads) passes.push(arg);
  });
  assert.equal(passes.length, 1);
});

/** The SRN types `srnRegistry.ts` declares `tagged: true`. */
const tagCarryingTypes = () => {
  const types = new Set();
  walk(parse(registryFile), (node) => {
    if (
      !ts.isPropertyAssignment(node) ||
      !ts.isCallExpression(node.initializer)
    ) {
      return;
    }
    const tagged = node.initializer.arguments.some((arg) => {
      return (
        ts.isObjectLiteralExpression(arg) &&
        arg.properties.some((prop) => {
          return (
            propName(prop) === 'tagged' &&
            prop.initializer.kind === ts.SyntaxKind.TrueKeyword
          );
        })
      );
    });
    if (tagged) types.add(propName(node));
  });
  return types;
};

const unwrap = (node) => {
  let current = node;
  while (
    ts.isAwaitExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
};

const objectProp = (object, name) => {
  if (!object || !ts.isObjectLiteralExpression(object)) return undefined;
  const prop = object.properties.find((candidate) => {
    return propName(candidate) === name;
  });
  return prop && ts.isPropertyAssignment(prop) ? prop.initializer : undefined;
};

const stringOf = (node) => {
  return node && ts.isStringLiteralLikeNode(node) ? node.text : undefined;
};

/**
 * The tagged nodes a check's `resource` names: its leaf when named by id, and
 * its parent, through `projectSrn` or `carriedResource`.
 */
const namedTaggedNodes = (args) => {
  const call = unwrap(args.resource);
  if (!ts.isCallExpression(call)) return [];
  const [arg] = call.arguments;
  const callee = calleeName(call);
  const target =
    callee === 'carriedResource'
      ? objectProp(arg, 'target')
      : callee === 'projectSrn'
        ? arg
        : undefined;
  if (!target) return [];
  const leafType = stringOf(
    objectProp(target, 'resourceType') ?? objectProp(target, 'type')
  );
  const leafNamed =
    objectProp(target, 'resourceId') !== undefined ||
    objectProp(target, 'id') !== undefined ||
    target.properties.some((prop) => {
      return ts.isShorthandPropertyAssignment(prop) && propName(prop) === 'id';
    });
  const parentType = stringOf(objectProp(objectProp(target, 'parent'), 'type'));
  return [leafNamed ? leafType : undefined, parentType].filter((type) => {
    return type !== undefined && args.tagged.has(type);
  });
};

const carriesTagBags = (object) => {
  return object.properties.some((prop) => {
    return ts.isSpreadAssignment(prop) || propName(prop) === 'tagBags';
  });
};

/** Checks naming a tagged node by id, or under a tagged parent, without `tagBags`. */
const checksWithoutTagBags = () => {
  const tagged = tagCarryingTypes();
  const found = [];
  for (const file of sourceFiles(serverSrc)) {
    walk(parse(file), (node) => {
      if (!ts.isCallExpression(node) || !CHECKS.has(calleeName(node))) return;
      for (const arg of node.arguments) {
        walk(arg, (inner) => {
          if (!ts.isObjectLiteralExpression(inner)) return;
          const resource = objectProp(inner, 'resource');
          if (!resource || carriesTagBags(inner)) return;
          const types = namedTaggedNodes({ resource, tagged });
          if (types.length === 0) return;
          const { line } = inner
            .getSourceFile()
            .getLineAndCharacterOfPosition(inner.getStart());
          found.push(
            `${path.relative(repoRoot, file)}:${line + 1} (${types.join(', ')})`
          );
        });
      }
    });
  }
  return found;
};

test('every check naming a tagged node by id or under a tagged parent passes its tagBags', () => {
  assert.deepEqual(checksWithoutTagBags(), []);
});

/**
 * The step reader returns both bags of each node; a site taking it whole
 * (a spread, directly or through one binding) cannot drop the tags.
 */
test("every read of a check's step bags is spread into the check whole", () => {
  const partial = [];
  for (const file of sourceFiles(serverSrc)) {
    const source = fs.readFileSync(file, 'utf8');
    if (/\breadSystemTagBags\b/.test(source)) {
      partial.push(`${path.relative(repoRoot, file)} (readSystemTagBags)`);
    }
    walk(parse(file), (node) => {
      if (!ts.isCallExpression(node) || calleeName(node) !== STEP_READER) {
        return;
      }
      let outer = node.parent;
      while (
        ts.isAwaitExpression(outer) ||
        ts.isParenthesizedExpression(outer)
      ) {
        outer = outer.parent;
      }
      if (ts.isSpreadAssignment(outer)) return;
      if (
        ts.isVariableDeclaration(outer) &&
        ts.isIdentifier(outer.name) &&
        new RegExp(`\\.\\.\\.${outer.name.text}\\b`).test(source)
      ) {
        return;
      }
      const { line } = node
        .getSourceFile()
        .getLineAndCharacterOfPosition(node.getStart());
      partial.push(`${path.relative(repoRoot, file)}:${line + 1}`);
    });
  }
  assert.deepEqual(partial, []);
});
