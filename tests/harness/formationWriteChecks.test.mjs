import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isFunction, lookup, parse } from './sourceBindings.mjs';
import { stripComments } from './sourceText.mjs';
import { ts } from './typescript.mjs';

const moduleDir = fileURLToPath(
  new URL('../../packages/server/src/lib/formation-modules/', import.meta.url)
);

/** A synchronous check by the repo's naming: it refuses a value by throwing. */
const CHECK_NAME = /^(?:assert|validate|parse|throw|check)[A-Z]/;

/** A name the writer's grants arrive under: a check taking one reads the actor. */
const WRITER_FIELD = /^(?:actor|writer)/;

const isAsync = (node) => {
  return (node.modifiers ?? []).some((modifier) => {
    return modifier.kind === ts.SyntaxKind.AsyncKeyword;
  });
};

/** Whether `node` holds an `await` outside any function nested in it. */
const awaits = (node) => {
  if (ts.isAwaitExpression(node)) return true;
  if (isFunction(node)) return false;
  return node.forEachChild(awaits) ?? false;
};

/** The variables `node` reads, without property or key names. */
const readNames = (node, names = new Set()) => {
  if (
    ts.isIdentifier(node) &&
    !(
      ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
    ) &&
    !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)
  ) {
    names.add(node.text);
  }
  node.forEachChild((child) => {
    readNames(child, names);
  });
  return names;
};

const boundNames = (name, names = new Set()) => {
  if (ts.isIdentifier(name)) {
    names.add(name.text);
  } else {
    for (const element of name.elements ?? []) {
      // A hole in an array pattern is a binding element with no name.
      if (element.name) boundNames(element.name, names);
    }
  }
  return names;
};

/** Whether `node` reads stored state: an `await` or a variable that holds one. */
const readsStored = (node, stored) => {
  return (
    awaits(node) ||
    [...readNames(node)].some((name) => {
      return stored.has(name);
    })
  );
};

/** The variables of `fn` holding stored state, read or derived from a read. */
const storedVariables = (fn, storedParams) => {
  const stored = new Set();
  if (storedParams) {
    for (const parameter of fn.parameters) boundNames(parameter.name, stored);
  }
  const assignments = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      assignments.push([node.name, node.initializer]);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      assignments.push([node.left, node.right]);
    }
    node.forEachChild(visit);
  };
  visit(fn.body);
  for (let size = -1; size !== stored.size;) {
    size = stored.size;
    for (const [name, value] of assignments) {
      if (readsStored(value, stored)) boundNames(name, stored);
    }
  }
  return stored;
};

/** Whether the check's own declaration takes the writer. */
const takesWriter = (callee) => {
  const type = callee?.value.parameters?.[0]?.type;
  return (
    type !== undefined &&
    ts.isTypeLiteralNode(type) &&
    type.members.some((member) => {
      return WRITER_FIELD.test(member.name?.getText() ?? '');
    })
  );
};

const isCheckCall = (node) => {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    CHECK_NAME.test(node.expression.text)
  );
};

/**
 * Whether a call to the check `callee` judges only what the write declares: a
 * check is the project's, run only at deploy, when it is async or awaited,
 * reads stored state (an awaited value or one derived from it), or takes the
 * writer; a wrapper of a check's result (`assertValid(validateX(…))`) is that
 * check.
 */
const judgesDeclared = ({ node, callee, stored }) => {
  const args = node.arguments;
  return (
    !ts.isAwaitExpression(node.parent) &&
    !(callee && isAsync(callee.value)) &&
    !args.some((argument) => {
      return readsStored(argument, stored);
    }) &&
    !takesWriter(callee) &&
    !(args.length > 0 && args.every(isCheckCall))
  );
};

/**
 * The checks `fn` (declared in `file`) runs on what the write declares,
 * following the file's own helpers, whose parameters are stored state when
 * every argument passed is.
 */
const syncChecks = ({
  file,
  fn,
  storedParams = false,
  seen = new Map(),
  found = new Set(),
}) => {
  const visits = seen.get(fn) ?? new Set();
  if (visits.has(storedParams)) return found;
  seen.set(fn, visits.add(storedParams));
  const stored = storedVariables(fn, storedParams);
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const callee = lookup(file, name, 'functions');
      if (callee?.file === file) {
        syncChecks({
          file,
          fn: callee.value,
          storedParams:
            node.arguments.length > 0 &&
            node.arguments.every((argument) => {
              return readsStored(argument, stored);
            }),
          seen,
          found,
        });
      } else if (
        CHECK_NAME.test(name) &&
        judgesDeclared({ node, callee, stored })
      ) {
        found.add(name);
      }
    }
    node.forEachChild(visit);
  };
  visit(fn.body);
  return found;
};

/** The `defineFormationModule({ … })` literal's `create` and `update`. */
const writeOperations = (file) => {
  let definition;
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'defineFormationModule' &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      definition = node.arguments[0];
    }
    node.forEachChild(visit);
  };
  visit(parse(file));
  return (definition?.properties ?? []).filter((property) => {
    return (
      ts.isPropertyAssignment(property) &&
      ['create', 'update'].includes(property.name.getText()) &&
      isFunction(property.initializer)
    );
  });
};

/** The checks the functions `node` calls from other files reach. */
const importedChecks = ({ file, node, skip = [], found = new Set() }) => {
  if (skip.includes(node)) return found;
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const callee = lookup(file, node.expression.text, 'functions');
    if (callee && callee.file !== file) {
      syncChecks({ file: callee.file, fn: callee.value, found });
    }
  }
  node.forEachChild((child) => {
    importedChecks({ file, node: child, skip, found });
  });
  return found;
};

/** The checks on what it declares a module's create or update reaches. */
const writeChecks = (fileName) => {
  const file = path.join(moduleDir, fileName);
  const reached = new Set();
  for (const operation of writeOperations(file)) {
    importedChecks({ file, node: operation.initializer, found: reached });
  }
  return reached;
};

/**
 * The checks a module's writes reach that its validation neither names nor
 * reaches through the functions it calls.
 */
const applyOnlyChecks = (fileName) => {
  const file = path.join(moduleDir, fileName);
  const operations = writeOperations(file);
  const validated = importedChecks({
    file,
    node: parse(file),
    skip: operations,
  });
  let rest = parse(file).getFullText();
  for (const operation of operations) {
    rest = rest.replace(operation.getFullText(), '');
  }
  const validation = stripComments(rest);
  return [...writeChecks(fileName)]
    .filter((name) => {
      return (
        !validated.has(name) && !new RegExp(`\\b${name}\\b`).test(validation)
      );
    })
    .sort();
};

const moduleFiles = fs.readdirSync(moduleDir).filter((name) => {
  return (
    name.endsWith('FormationModule.ts') &&
    fs
      .readFileSync(path.join(moduleDir, name), 'utf-8')
      .includes('defineFormationModule({')
  );
});

/**
 * A template validate accepts is one deploy does not refuse for its shape: a
 * synchronous check a module's create or update reaches runs in its
 * validation too, by the same function.
 */
describe('formation write checks run at validation', () => {
  test('the scan finds the formation modules', () => {
    assert.ok(moduleFiles.length > 20);
  });

  test('a check on the declared value counts; one reading the project does not', () => {
    const agent = writeChecks('agentsFormationModule.ts');
    assert.ok(agent.has('assertRunAsHasPolicies'));
    assert.ok(!agent.has('parseActiveRelease'));
    assert.ok(
      !writeChecks('memoriesFormationModule.ts').has('assertWritePrecondition')
    );
    assert.ok(
      !writeChecks('policiesFormationModule.ts').has('assertMayWriteDenial')
    );
    assert.ok(
      !writeChecks('modelRoutesFormationModule.ts').has('assertModelOffered')
    );
  });

  for (const fileName of moduleFiles) {
    test(`${fileName} validates what its writes check`, () => {
      assert.deepEqual(applyOnlyChecks(fileName), []);
    });
  }
});
