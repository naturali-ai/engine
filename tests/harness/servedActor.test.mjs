import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { actorNamingOperations } from './actorNamingOperations.mjs';
import { MODULES } from './servedActorModules.mjs';
import {
  SERVED_ACTOR_EXTENSION,
  specOperations,
} from './servedActorOperations.mjs';
import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const restDir = path.join(repoRoot, 'packages/server/src/rest/v1');
const CHOKEPOINT = 'servedActor.ts';
const ROUTE = /\b\w+\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(restDir, file), 'utf-8'));
};

const restFiles = fs
  .readdirSync(restDir)
  .filter((file) => {
    return file.endsWith('.ts');
  })
  .sort();

/**
 * Operations whose answer names an actor without being an item the actor
 * owns: each answers the credential's own sign-in or token.
 */
const NOT_ACTOR_ITEMS = {
  'POST /actor-auth/code/verify': 'answers the actor signing in',
  'POST /actor-auth/code/redeem': 'answers the actor signing in',
  'POST /oauth-connections/sign-in/verify': 'answers the actor signing in',
  'POST /oauth-connections/sign-in/redeem': 'answers the actor signing in',
  'GET /oauth-connections/callback':
    "the provider's redirect, with no credential",
};

/** Operations the declaration gate refuses to every request serving an actor. */
const REFUSED = new Set(
  specOperations()
    .filter(({ operation }) => {
      return operation[SERVED_ACTOR_EXTENSION] === 'refused';
    })
    .map(({ route }) => {
      return route;
    })
);

const LIST_ACTOR =
  /\b(servedListActor|memoryListActor|knowledgeScope)\(|\bresolveListScope\(\{[^;]*\bowner: (named|served)ListOwner\(/;

const ownedBy = (route) => {
  return MODULES.find((module) => {
    return module.owns(route);
  });
};

/** Every route handler, with its source. */
const allRoutes = () => {
  const routes = [];
  for (const file of restFiles) {
    const source = code(file);
    const matches = [...source.matchAll(ROUTE)];
    for (const [index, match] of matches.entries()) {
      const route = `${match[1].toUpperCase()} ${match[2]}`;
      routes.push({
        file,
        route,
        module: ownedBy(route),
        handler: source.slice(match.index, matches[index + 1]?.index),
      });
    }
  }
  return routes;
};

/** The routes of an actor-owned module. */
const ownedRoutes = () => {
  return allRoutes().filter(({ module }) => {
    return module !== undefined;
  });
};

const operations = new Map(
  specOperations().map(({ route, operation }) => {
    return [route, operation];
  })
);

const isOwn = (route) => {
  return operations.get(route)?.[SERVED_ACTOR_EXTENSION] === 'own';
};

const confinementOf = ({ route, module }) => {
  if (route === module.create) {
    return module.createCall ?? /\bservedCreateActor\(/;
  }
  if (module.list.includes(route)) return LIST_ACTOR;
  return module.item;
};

/** The body of `export const <name> =` up to its closing `};`. */
const definition = (file, name) => {
  const source = code(file);
  const start = source.search(new RegExp(`(export )?const ${name} = `));
  assert.notEqual(start, -1, `${name} is not defined in ${file}`);
  return source.slice(start, source.indexOf('\n};', start));
};

/**
 * A request serving an actor reaches that actor's items of the modules above
 * only. Every route of them confines through one call per kind, and each call
 * reads the served actor only through `servedActor.ts`, so no route answers the
 * confinement its own way. An operation whose answer names an
 * actor belongs to one of those modules, unless listed below.
 */
describe('served actor confinement', () => {
  // A route that names its own way to act for someone is one more place to
  // confine: any route serves the actor these state, and reads no other.
  test('only the credential resolvers state whom a request serves', () => {
    const srcDir = path.join(repoRoot, 'packages/server/src');
    const stating = fs
      .readdirSync(srcDir, { recursive: true })
      .filter((file) => {
        return (
          file.endsWith('.ts') &&
          /\b(requestActorId|requestOnBehalfOf|resolveActorToken)\(/.test(
            stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'))
          )
        );
      })
      .sort();
    assert.deepEqual(stating, [
      'middleware/auth.ts',
      'middleware/authActorHeader.ts',
      'middleware/authOnBehalfOf.ts',
    ]);
  });

  test('every actor-owned route confines to the served actor', () => {
    const routes = ownedRoutes();
    for (const module of MODULES) {
      assert.ok(
        routes.some((route) => {
          return route.module === module;
        }),
        `no route found for ${module.list[0]}`
      );
    }
    const unconfined = routes
      .filter((route) => {
        return !confinementOf(route).test(route.handler);
      })
      .map(({ file, route }) => {
        return `${file}: ${route}`;
      });
    assert.deepEqual(unconfined, []);
  });
});

/** The call each module confines through does confine. */
describe('served actor gates', () => {
  test('each item gate refuses an item outside the served actor', () => {
    for (const [file, name] of [
      ['sessions.ts', 'checkSessionAccess'],
      ['conversationHelpers.ts', 'requireConversationAccess'],
      ['memoryEntryAccess.ts', 'resolveEntryForAction'],
      ['playbookAccess.ts', 'pinnedCase'],
      ['exceptions.ts', 'requireExceptionAccess'],
      ['actorAccess.ts', 'authorizeActor'],
    ]) {
      assert.match(
        definition(file, name),
        /\bassertServedActorItem\(/,
        `${name} does not refuse an item outside the served actor`
      );
    }
  });

  test('each item owned through other rows states its owner', () => {
    for (const [file, name] of [
      ['actorGroups.ts', 'itemAccess'],
      ['addresses.ts', 'addressAccess'],
      ['decisionAccess.ts', 'decisionAccess'],
      ['generations.ts', 'generationAccess'],
      ['oauthConnections.ts', 'oauthConnectionAccess'],
      ['traces.ts', 'traceAccess'],
    ]) {
      assert.match(
        code(file),
        new RegExp(
          `const ${name} = makeItemRouteAuthorizer\\(\\{[^;]*\\bbelongs\\b`
        )
      );
    }
  });

  test('the shared gates confine by the owner they are given', () => {
    assert.match(code('resourceAccess.ts'), /\bassertServedOwner\(/);
    assert.match(code('resourceAccess.ts'), /\bisOutsideServedActor\(/);
    assert.match(
      definition('servedActor.ts', 'namedListOwner'),
      /\bservedListActor\(/
    );
  });

  test('a generation another route names is confined too', () => {
    assert.match(
      definition('generations.ts', 'authorizeNamedGeneration'),
      /\bassertServedActorOwns\(/
    );
    const readers = restFiles.filter((file) => {
      return (
        file !== 'generations.ts' &&
        /\bgenerations\.findScope\b/.test(code(file))
      );
    });
    assert.deepEqual(readers, []);
  });

  test('the sessions a session lists as its forks are narrowed to the served actor', () => {
    assert.match(
      code('sessionSubResources.ts'),
      /\blistSessionForks\(\{[^}]*\bactorId: servedListOwner\(ctx\)\.actorId/
    );
  });

  test('the actor-group gate reads the served actor and its membership', () => {
    const gate = definition('actorGroups.ts', 'groupAccess');
    assert.match(gate, /\bservedActor\(ctx\)/);
    assert.match(gate, /\bfindActorGroupMembership\(/);
  });

  test('each listing narrows through servedListActor', () => {
    for (const [file, name] of [
      ['memoryPins.ts', 'memoryListActor'],
      ['knowledge.ts', 'knowledgeScope'],
    ]) {
      assert.match(definition(file, name), /\bservedListActor\(/);
    }
  });
});

/** The served actor and the pins are read at the gates only. */
describe('served actor readers', () => {
  test('only servedActor.ts reads the served actor', () => {
    const readers = restFiles.filter((file) => {
      return file !== CHOKEPOINT && /authUser\??\.actor\b/.test(code(file));
    });
    assert.deepEqual(readers, []);
  });

  test('no route reads an actor pin itself', () => {
    const readers = restFiles.filter((file) => {
      return (
        !['memoryPins.ts', 'playbookCases.ts'].includes(file) &&
        /Pins\.read\(\s*ctx,\s*'actor_id'/.test(code(file))
      );
    });
    assert.deepEqual(readers, []);
  });
});

describe('served actor trace ids', () => {
  test('a trace id a request body names is read by callerTraceIds alone', () => {
    const readers = restFiles.filter((file) => {
      return (
        file !== 'callerTraceIds.ts' &&
        /\bbody\)?\??\.(\w+_)?trace_id\b/.test(code(file))
      );
    });
    assert.deepEqual(readers, []);
    assert.match(
      definition('callerTraceIds.ts', 'callerTraceIds'),
      /\bassertServedActorOwns\(/
    );
  });
});

/** What names no actor of its own and is reached through what it measures. */
describe('served actor usage', () => {
  test('a receipt is confined for a generation and for a run', () => {
    const gate = definition('usage.ts', 'resolveReceipt');
    for (const belongs of ['isActorsGeneration', 'isActorsOrchestrationRun']) {
      assert.match(
        gate,
        new RegExp(`\\bassertServedActorOwns\\(\\{[^}]*belongs: ${belongs}\\b`)
      );
    }
  });
});

/** A run names its actor in its authority; a quota's usage is someone's. */
describe('served actor runs and quotas', () => {
  test('the gate of every run route confines the run', () => {
    assert.match(
      definition('orchestrationAccess.ts', 'authorizeRun'),
      /\bassertServedActorOwns\(\{[^}]*belongs: isActorsOrchestrationRun\b/
    );
    for (const name of ['authorizeRunRead', 'authorizeRunWrite']) {
      assert.match(
        definition('orchestrationAccess.ts', name),
        /\bauthorizeRun\(/
      );
    }
  });

  test('a quota is answered through answerQuota only', () => {
    assert.match(
      definition('quotas.ts', 'answerQuota'),
      /\boutsideServedActor\(/
    );
    const handlers = allRoutes().filter(({ file, route }) => {
      return file === 'quotas.ts' && !REFUSED.has(route);
    });
    const bodies = [
      definition('quotas.ts', 'answerQuota'),
      ...handlers.map(({ handler }) => {
        return handler;
      }),
    ].flatMap((source) => {
      return [...source.matchAll(/\bctx\.body = (?:await )?(\w+)/g)].map(
        ([, answered]) => {
          return answered;
        }
      );
    });
    assert.deepEqual(bodies, ['hidden', 'listQuotas']);
  });
});

/** An actor's own record: every route of it, those a helper mounts included. */
describe('served actor record', () => {
  test('the tag routes authorize as the other actor routes do', () => {
    assert.match(
      definition('actorTags.ts', 'resolveActor'),
      /\bauthorizeActor\(/
    );
  });

  test('only authorizeActor finds the actor a route names', () => {
    const readers = restFiles.filter((file) => {
      return /\bactors\.findScope\b/.test(code(file));
    });
    assert.deepEqual(readers, ['actorAccess.ts']);
  });
});

const OWNED_SCOPE =
  /const \{([^}]*)\} = await resolveListScope\(\{([^;]*)\}\);/g;

/** Whether a list of `file` states an owner and drops the actor it gets. */
const dropsOwner = (file) => {
  return [...code(file).matchAll(OWNED_SCOPE)].some(([, names, args]) => {
    return /ListOwner\(/.test(args) && !/\bactorId\b/.test(names);
  });
};

/** What a call states of an owner agrees with what its operation declares. */
describe('served actor owners', () => {
  test("no list of an own operation is stated as nobody's", () => {
    const stated = allRoutes().filter(({ route, module, handler }) => {
      const confinesItem = module && !module.list.includes(route);
      return (
        isOwn(route) &&
        !confinesItem &&
        /\bresolveListScope\(\{[^;]*\bowner: 'nobody'/.test(handler)
      );
    });
    assert.deepEqual(
      stated.map(({ route }) => {
        return route;
      }),
      []
    );
  });

  test('every list stating an owner reads the actor it narrows to', () => {
    assert.deepEqual(restFiles.filter(dropsOwner), []);
  });
});

/** Every operation whose answer names an actor, and the address binding. */
describe('served actor coverage', () => {
  test('every operation whose items name an actor is confined', () => {
    const outside = actorNamingOperations().filter((route) => {
      return (
        !ownedBy(route) && !REFUSED.has(route) && !(route in NOT_ACTOR_ITEMS)
      );
    });
    assert.deepEqual(outside, []);
  });

  test('a find-or-create of an actor answers no other than the served one', () => {
    assert.match(
      code('actors.ts'),
      /\bawait performCreateActor\(\{[\s\S]*?\bfindsOnly: servedActor\(ctx\)/
    );
  });

  test('a request serving an actor creates no actor token', () => {
    assert.match(
      definition('actorTokens.ts', 'assertServesNoActor'),
      /\bservedActor\(ctx\) === null\) return;[\s\S]*\bthrow /
    );
  });

  test('a request serving an actor binds no address to one', () => {
    const route = ownedRoutes().find(({ route }) => {
      return route === 'PATCH /addresses/:address_id';
    });
    assert.match(
      route.handler,
      /\bassertLinkBinds\(\{ ctx, binds: body\.actor_id !== undefined \}\)/
    );
    assert.match(
      definition('addresses.ts', 'assertLinkBinds'),
      /\bservedActor\(args\.ctx\) !== null/
    );
  });
});
