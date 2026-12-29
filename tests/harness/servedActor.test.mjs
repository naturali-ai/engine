import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { actorNamingOperations } from './actorNamingOperations.mjs';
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
 * Every module whose items belong to an actor: which routes are its, and the
 * call that confines each kind of route to the actor the request serves.
 */
const MODULES = [
  {
    owns: (route) => {
      return / \/sessions(\/|$)/.test(route);
    },
    create: 'POST /sessions',
    list: ['GET /sessions'],
    item: /\bcheckSessionAccess\(/,
  },
  {
    owns: (route) => {
      return / \/conversations(\/|$)/.test(route);
    },
    create: 'POST /conversations',
    list: ['GET /conversations'],
    item: /\brequireConversationAccess\(/,
  },
  {
    owns: (route) => {
      return / \/memories(\/|$)|^GET \/memory-stores\/:memory_store_id\/(export|assertions)$/.test(
        route
      );
    },
    create: 'POST /memories',
    list: [
      'GET /memories',
      'GET /memory-stores/:memory_store_id/export',
      'GET /memory-stores/:memory_store_id/assertions',
    ],
    item: /\bresolveEntryForAction\(/,
  },
  {
    owns: (route) => {
      return / \/playbook-cases(\/|$)|^POST \/playbooks\/:playbook_id\/cases$/.test(
        route
      );
    },
    create: 'POST /playbooks/:playbook_id/cases',
    list: ['GET /playbook-cases'],
    item: /\bplaybookCaseAccess\.authorize(Read|Write)\(/,
  },
  {
    owns: (route) => {
      return (
        /^(GET|POST) \/decisions(\/recurrences|\/:decision_id(\/answer)?)?$/.test(
          route
        ) && route !== 'POST /decisions'
      );
    },
    create: null,
    list: ['GET /decisions', 'GET /decisions/recurrences'],
    item: /\bdecisionAccess\.authorize(Read|Write)\(/,
  },
  {
    owns: (route) => {
      return (
        / \/actor-groups(\/|$)/.test(route) && route !== 'POST /actor-groups'
      );
    },
    create: null,
    list: ['GET /actor-groups'],
    item: /\bgroupAccess\(/,
  },
  {
    owns: (route) => {
      return / \/addresses(\/|$)/.test(route);
    },
    create: 'POST /addresses',
    createCall: /\bassertLinkBinds\(\{ ctx, binds: true \}\)/,
    list: ['GET /addresses'],
    item: /\baddressAccess\.authorize(Read|Write)\(/,
  },
  {
    owns: (route) => {
      return / \/generations(\/|$)/.test(route);
    },
    create: null,
    list: ['GET /generations'],
    item: /\bgenerationAccess\.authorize(Read|Write)\(/,
  },
  {
    owns: (route) => {
      return / \/traces(\/|$)/.test(route);
    },
    create: null,
    list: ['GET /traces'],
    item: /\btraceAccess\.authorize(Read|Write)\(/,
  },
  {
    owns: (route) => {
      return / \/exceptions(\/|$)/.test(route);
    },
    create: null,
    list: ['GET /exceptions'],
    item: /\brequireExceptionAccess\(/,
  },
  {
    owns: (route) => {
      return / \/actor-tokens(\/|$)/.test(route);
    },
    create: 'POST /actor-tokens',
    list: ['GET /actor-tokens'],
    item: /\bassertServedActorItem\(/,
  },
  {
    owns: (route) => {
      return / \/oauth-connections(\/:oauth_connection_id(\/|$)|$)/.test(route);
    },
    create: 'POST /oauth-connections',
    list: ['GET /oauth-connections'],
    item: /\boauthConnectionAccess\.authorize(Read|Write)\(/,
  },
  {
    owns: (route) => {
      return route === 'POST /knowledge/search';
    },
    create: null,
    list: ['POST /knowledge/search'],
    item: null,
  },
  {
    owns: (route) => {
      return /^GET \/usage\/(events|aggregate|receipt)$/.test(route);
    },
    create: null,
    list: ['GET /usage/events', 'GET /usage/aggregate'],
    item: /\bresolveReceipt\(/,
  },
  {
    owns: (route) => {
      return / \/actors(\/|$)/.test(route) && route !== 'POST /actors';
    },
    create: null,
    list: ['GET /actors'],
    listCall: /\bactorId: servedActor\(ctx\)/,
    item: /\bauthorizeActor\(/,
  },
  {
    owns: (route) => {
      return (
        / \/orchestration-runs(\/|$)/.test(route) &&
        route !== 'POST /orchestration-runs'
      );
    },
    create: null,
    list: ['GET /orchestration-runs'],
    listCall: /\bactorId: servedActor\(ctx\)/,
    item: /\bauthorizeRun(Read|Write)\(/,
  },
];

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

const LIST_ACTOR =
  /\b(servedListActor|caseListActor|memoryListActor|knowledgeOwner|decisionListActor|usageNarrowings)\(/;

const ownedBy = (route) => {
  return MODULES.find((module) => {
    return module.owns(route);
  });
};

/** Every route handler of an actor-owned module, with its source. */
const ownedRoutes = () => {
  const routes = [];
  for (const file of restFiles) {
    const source = code(file);
    const matches = [...source.matchAll(ROUTE)];
    for (const [index, match] of matches.entries()) {
      const route = `${match[1].toUpperCase()} ${match[2]}`;
      const module = ownedBy(route);
      if (!module) continue;
      routes.push({
        file,
        route,
        module,
        handler: source.slice(match.index, matches[index + 1]?.index),
      });
    }
  }
  return routes;
};

const confinementOf = ({ route, module }) => {
  if (route === module.create) {
    return module.createCall ?? /\bservedCreateActor\(/;
  }
  if (module.list.includes(route)) return module.listCall ?? LIST_ACTOR;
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
      ['addresses.ts', 'servedAddress'],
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

  test('each item owned through other rows is gated by servedActorAccess', () => {
    for (const [file, name] of [
      ['decisionAccess.ts', 'decisionAccess'],
      ['generations.ts', 'generationAccess'],
      ['oauthConnections.ts', 'oauthConnectionAccess'],
      ['traces.ts', 'traceAccess'],
    ]) {
      assert.match(
        code(file),
        new RegExp(`const ${name} = servedActorAccess\\(`)
      );
    }
    assert.match(
      definition('servedActorAccess.ts', 'servedActorAccess'),
      /confined\(access\.authorizeRead\)[\s\S]*confined\(access\.authorizeWrite\)/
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

  test('the actor-group gate reads the served actor and its membership', () => {
    const gate = definition('actorGroups.ts', 'groupAccess');
    assert.match(gate, /\bservedActor\(ctx\)/);
    assert.match(gate, /\bfindActorGroupMembership\(/);
  });

  test('each listing narrows through servedListActor', () => {
    for (const [file, name] of [
      ['playbookAccess.ts', 'caseListActor'],
      ['memoryPins.ts', 'memoryListActor'],
      ['knowledge.ts', 'knowledgeOwner'],
      ['usage.ts', 'usageNarrowings'],
    ]) {
      assert.match(definition(file, name), /\bservedListActor\(/);
    }
  });

  test('only servedActor.ts reads the served actor', () => {
    const readers = restFiles.filter((file) => {
      return file !== CHOKEPOINT && /authUser\??\.actor\b/.test(code(file));
    });
    assert.deepEqual(readers, []);
  });

  test('no route reads an actor pin itself', () => {
    const readers = restFiles.filter((file) => {
      return (
        !['memoryPins.ts', 'playbookAccess.ts'].includes(file) &&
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
    const bodies = [
      ...code('quotas.ts').matchAll(/\bctx\.body = (?:await )?(\w+)/g),
    ].map(([, answered]) => {
      return answered;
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

/** Every operation whose answer names an actor, and the address binding. */
describe('served actor coverage', () => {
  test('every operation whose items name an actor is confined', () => {
    const outside = actorNamingOperations().filter((route) => {
      return !ownedBy(route) && !(route in NOT_ACTOR_ITEMS);
    });
    assert.deepEqual(outside, []);
  });

  test('a find-or-create of an actor answers no other than the served one', () => {
    assert.match(
      code('actors.ts'),
      /\bawait performCreateActor\(\{[\s\S]*?\bfindsOnly: servedActor\(ctx\)/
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
