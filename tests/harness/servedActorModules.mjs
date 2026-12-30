/**
 * Every module whose items belong to an actor: which routes are its, and the
 * call that confines each kind of route to the actor the request serves.
 */
export const MODULES = [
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
      return (
        / \/subscriptions(\/|$)/.test(route) &&
        route !== 'POST /subscriptions/events'
      );
    },
    create: null,
    list: ['GET /subscriptions', 'GET /subscriptions/entitlements'],
    item: /\bsubscriptionAccess\.authorizeRead\(/,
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
    createCall: /\bassertServesNoActor\(ctx\);/,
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
    item: /\bauthorizeRun(Read|Write)\(/,
  },
  {
    owns: (route) => {
      return (
        /^GET \/documents(\/export)?$/.test(route) ||
        (/ \/documents\/:document_id(\/|$)/.test(route) &&
          !route.endsWith('/ingestion-callback'))
      );
    },
    create: null,
    list: ['GET /documents', 'GET /documents/export'],
    item: /\b(assertDocumentPermission|gateDocument|requireDocument)\(/,
  },
  {
    owns: (route) => {
      return route === 'GET /files' || / \/files\/:file_id(\/|$)/.test(route);
    },
    create: null,
    list: ['GET /files'],
    item: /\b(ensureAllowed|ensureDownloadAuthorized)\(/,
  },
];
