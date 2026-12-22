import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  declareDenialCodes,
  declareOrganizationQuotaRefusals,
  isDeclaredDenialCode,
  ORGANIZATION_REFUSAL_KEYS,
  organizationQuotaRefusal,
  type OrganizationRefusalMetric,
  parseDenialCodes,
  parseOrganizationQuotaRefusals,
} from 'src/errors';
import { FORMATION_RESOURCE_TYPES_CONFIG_ENV } from 'src/lib/formationResourceTypeConfig';
import { loadFormationResourceTypeConfig } from 'src/lib/formationResourceTypeConfigFile';
import { builtInResourceTypes } from 'src/lib/formationsRegistry';
import { IAM } from 'src/lib/iamEngine';
import {
  findActionResourceTypes,
  findOrganizationActionResourceTypes,
  IAM_REGISTRATIONS_CONFIG_ENV,
  initIamRegistrations,
  loadIamRegistrationConfig,
  parseIamRegistrationConfig,
  registerIamRegistrations,
  unregisterIamRegistrations,
} from 'src/lib/iamRegistrations';
import { parseSrn } from 'src/lib/srn';
import { findSrnType, srnPlacementError } from 'src/lib/srnRegistry';

// Parsed once at boot, where every rejection is a hard failure: a `lib/` test
// per the keep-list rule.

const RELAYS = {
  module: 'relays',
  resource_types: ['relay'],
  actions: [{ action: 'relays:CreateRelay', description: 'Create one' }],
};

const TYPES = [
  { type: 'relay', parents: ['project'], tagged: true },
  { type: 'top_up', parents: ['organization'] },
];

const parseConfig = (config: Record<string, unknown>) => {
  return parseIamRegistrationConfig({ config, source: 'cfg' });
};

const parse = (modules: unknown[]) => {
  return parseConfig({ types: TYPES, modules }).modules;
};

describe('parseIamRegistrationConfig', () => {
  test('returns one registration per module', () => {
    const [registration] = parse([RELAYS]);

    expect(registration.module).toBe('relays');
    expect([...registration.resourceTypes]).toEqual(['relay']);
    expect(registration.actions.get('relays:CreateRelay')).toBe(
      'Create one'
    );
  });

  test.each<[string, unknown]>([
    ['config without modules', {}],
    ['modules not an array', { modules: {} }],
  ])('rejects a %s', (_label, config) => {
    expect(() => {
      return parseIamRegistrationConfig({ config, source: 'cfg' });
    }).toThrow('`modules` must be an array');
  });

  test.each<[string, unknown[], string]>([
    ['a bad module name', [{ ...RELAYS, module: 'Chan' }], '`module`'],
    [
      'a built-in module name',
      [{ ...RELAYS, module: 'secrets', actions: [] }],
      'a built-in module',
    ],
    ['a duplicate module', [RELAYS, RELAYS], 'already declared'],
    [
      'missing resource types',
      [{ ...RELAYS, resource_types: [] }],
      '`resource_types`',
    ],
    [
      'a bad resource type',
      [{ ...RELAYS, resource_types: ['Relay'] }],
      "resource type 'Relay' must be an SRN type name",
    ],
    [
      'a resource type no registry or file type is',
      [{ ...RELAYS, resource_types: ['address'] }],
      "resource type 'address' is no SRN type; declare it in `types`",
    ],
    ['missing actions', [{ ...RELAYS, actions: [] }], '`actions`'],
    [
      'an action of another module',
      [{ ...RELAYS, actions: [{ action: 'secrets:GetSecret' }] }],
      'must be relays:<Operation>',
    ],
    [
      'a wildcard action',
      [{ ...RELAYS, actions: [{ action: 'relays:*' }] }],
      'must be relays:<Operation>',
    ],
    [
      'a duplicate action',
      [
        {
          ...RELAYS,
          actions: [
            { action: 'relays:GetRelay' },
            { action: 'relays:GetRelay' },
          ],
        },
      ],
      'declared more than once',
    ],
  ])('rejects %s', (_label, modules, message) => {
    expect(() => {
      return parse(modules);
    }).toThrow(message);
  });
});

describe('organization_actions', () => {
  const BILLING = {
    module: 'billing',
    organization_actions: [
      {
        action: 'billing:TopUp',
        resource_types: ['top_up'],
        description: 'Top up the balance',
      },
      { action: 'billing:GetPlan', resource_types: ['*'] },
    ],
  };

  test('a module may declare organization actions alone', () => {
    const [registration] = parse([BILLING]);

    expect(registration.actions.size).toBe(0);
    expect(registration.resourceTypes.size).toBe(0);
    expect(registration.organizationActions.get('billing:TopUp')).toEqual({
      resourceTypes: new Set(['top_up']),
      description: 'Top up the balance',
    });
    expect(
      registration.organizationActions.get('billing:GetPlan')?.resourceTypes
    ).toEqual(new Set(['*']));
  });

  test('a module may declare both', () => {
    const [registration] = parse([
      {
        ...RELAYS,
        organization_actions: [
          { action: 'relays:ListGroupRelays', resource_types: ['top_up'] },
        ],
      },
    ]);

    expect(registration.actions.has('relays:CreateRelay')).toBe(true);
    expect(
      registration.organizationActions.has('relays:ListGroupRelays')
    ).toBe(true);
  });

  test.each<[string, unknown[], string]>([
    [
      'a module declaring no action at all',
      [{ module: 'billing' }],
      '`actions` or `organization_actions`',
    ],
    [
      'organization actions not an array',
      [{ ...BILLING, organization_actions: {} }],
      '`organization_actions` must be a non-empty array',
    ],
    [
      'the organization module',
      [{ ...BILLING, module: 'organizations' }],
      'a built-in module',
    ],
    [
      'an action of another module',
      [
        {
          ...BILLING,
          organization_actions: [
            {
              action: 'organizations:CreateApiKey',
              resource_types: ['api_key'],
            },
          ],
        },
      ],
      'must be billing:<Operation>',
    ],
    [
      'an action without resource types',
      [
        {
          ...BILLING,
          organization_actions: [{ action: 'billing:TopUp' }],
        },
      ],
      "action 'billing:TopUp': `resource_types` must be a non-empty array",
    ],
    [
      'a bad resource type',
      [
        {
          ...BILLING,
          organization_actions: [
            { action: 'billing:TopUp', resource_types: ['TopUp'] },
          ],
        },
      ],
      "resource type 'TopUp' must be an SRN type name",
    ],
    [
      'a resource type a built-in organization action is checked on',
      [
        {
          ...BILLING,
          organization_actions: [
            { action: 'billing:TopUp', resource_types: ['statement'] },
          ],
        },
      ],
      "resource type 'statement' is a built-in organization type",
    ],
    [
      'an organization resource type another module registered',
      [
        BILLING,
        {
          module: 'assistant',
          organization_actions: [
            { action: 'assistant:CreateSession', resource_types: ['top_up'] },
          ],
        },
      ],
      "organization resource type 'top_up' is already registered by 'billing'",
    ],
    [
      'an action declared on both scopes',
      [
        {
          ...RELAYS,
          organization_actions: [
            { action: 'relays:CreateRelay', resource_types: ['relay'] },
          ],
        },
      ],
      'declared more than once',
    ],
  ])('rejects %s', (_label, modules, message) => {
    expect(() => {
      return parse(modules);
    }).toThrow(message);
  });
});

describe('types', () => {
  test('parses each type with its placement', () => {
    const { types } = parseConfig({
      types: [
        { type: 'relay', parents: ['project'], tagged: true },
        {
          type: 'relay_route',
          parents: ['relay'],
          cardinality: 'collection',
        },
        { type: 'plan', parents: ['organization'], cardinality: 'singleton' },
      ],
      modules: [],
    });

    expect(types).toEqual([
      { type: 'relay', parents: ['project'], tagged: true },
      {
        type: 'relay_route',
        parents: ['relay'],
        cardinality: 'collection',
      },
      { type: 'plan', parents: ['organization'], cardinality: 'singleton' },
    ]);
  });

  test('absent is none', () => {
    expect(parseConfig({ modules: [] }).types).toEqual([]);
  });

  test.each<[string, unknown, string]>([
    ['types not an array', {}, '`types` must be an array'],
    ['an entry not an object', ['relay'], 'types[0]: must be an object'],
    [
      'a camelCase type',
      [{ type: 'relayRoute', parents: ['project'] }],
      "`type` 'relayRoute' must be an SRN type name",
    ],
    [
      'no parents',
      [{ type: 'relay', parents: [] }],
      '`parents` must be a non-empty array',
    ],
    [
      'a parent no type is',
      [{ type: 'relay', parents: ['workspace'] }],
      "parent 'workspace' is no SRN type",
    ],
    [
      'an unknown cardinality',
      [{ type: 'relay', parents: ['project'], cardinality: 'many' }],
      '`cardinality` must be one of',
    ],
    [
      'a tagged that is not a boolean',
      [{ type: 'relay', parents: ['project'], tagged: 'yes' }],
      '`tagged` must be a boolean',
    ],
    [
      'an unknown field',
      [{ type: 'relay', parents: ['project'], overrides_builtin: true }],
      '`overrides_builtin` is not a type field',
    ],
    [
      'a type declared twice',
      [
        { type: 'relay', parents: ['project'] },
        { type: 'relay', parents: ['project'] },
      ],
      "types[1]: type 'relay' is declared more than once",
    ],
  ])('rejects %s', (_label, types, message) => {
    expect(() => {
      return parseConfig({ types, modules: [] });
    }).toThrow(message);
  });
});

describe('registerIamRegistrations', () => {
  afterEach(() => {
    unregisterIamRegistrations({
      modules: ['relays', 'billing', 'models', 'devanity', 'experts'],
      types: ['relay', 'top_up'],
    });
  });

  test('a registered type is in the SRN registry with its placement, and a name of it evaluates', () => {
    registerIamRegistrations({
      registrations: parseConfig({
        types: TYPES,
        modules: [
          RELAYS,
          {
            module: 'billing',
            organization_actions: [
              { action: 'billing:TopUp', resource_types: ['top_up'] },
            ],
          },
        ],
      }),
    });

    expect(findSrnType('relay')).toMatchObject({
      parents: ['project'],
      cardinality: 'collection',
      tagged: true,
      checkedBy: ['relays'],
    });
    const name = parseSrn('srn:project/proj_1/relay/ch_1');
    if (!name.ok) throw new Error(name.error);
    expect(srnPlacementError(name.value)).toBeNull();
    expect(findActionResourceTypes('relays:CreateRelay')).toEqual({
      registered: true,
      types: new Set(['relay']),
    });
    expect(findOrganizationActionResourceTypes('billing:TopUp')).toEqual(
      new Set(['top_up'])
    );
    expect(IAM.catalog.isKnownAction('relays:CreateRelay')).toBe(true);
    expect(IAM.catalog.isKnownAction('billing:TopUp')).toBe(true);
  });

  test('several modules may declare actions on one type, each on its own actions', () => {
    registerIamRegistrations({
      registrations: parseConfig({
        modules: [
          {
            module: 'devanity',
            resource_types: ['task', 'workflow', 'project'],
            actions: [{ action: 'devanity:AnswerDecision' }],
          },
          {
            module: 'experts',
            resource_types: ['project', 'formation'],
            actions: [{ action: 'experts:CreateExpert' }],
          },
        ],
      }),
    });

    expect(findActionResourceTypes('devanity:AnswerDecision')?.types).toEqual(
      new Set(['task', 'workflow', '*'])
    );
    expect(findActionResourceTypes('experts:CreateExpert')?.types).toEqual(
      new Set(['*', 'formation'])
    );
    expect(findActionResourceTypes('devanity:CreateExpert')).toBeUndefined();
  });

  test('a module may act on a built-in type without registering it', () => {
    registerIamRegistrations({
      registrations: parseConfig({
        modules: [
          {
            module: 'models',
            resource_types: ['model'],
            actions: [{ action: 'models:GetModel' }],
          },
        ],
      }),
    });

    expect(findActionResourceTypes('models:GetModel')?.types).toEqual(
      new Set(['model'])
    );
  });

  test('a type colliding with a built-in one is refused by the registry', () => {
    expect(() => {
      return registerIamRegistrations({
        registrations: parseConfig({
          types: [{ type: 'agent', parents: ['project'] }],
          modules: [],
        }),
      });
    }).toThrow("type 'agent' is built in");
  });

  test('an organization action on a type no organization SRN names is refused', () => {
    expect(() => {
      return registerIamRegistrations({
        registrations: parseConfig({
          types: TYPES,
          modules: [
            {
              module: 'relays',
              organization_actions: [
                {
                  action: 'relays:ListGroupRelays',
                  resource_types: ['relay'],
                },
              ],
            },
          ],
        }),
      });
    }).toThrow("type 'relay' does not sit under an organization");
    expect(
      findOrganizationActionResourceTypes('relays:ListGroupRelays')
    ).toBeUndefined();
  });

  test('unregistering withdraws the types and the actions on them', () => {
    registerIamRegistrations({
      registrations: parseConfig({ types: TYPES, modules: [RELAYS] }),
    });
    unregisterIamRegistrations({
      modules: ['relays'],
      types: TYPES.map(({ type }) => {
        return type;
      }),
    });

    expect(findSrnType('relay')).toBeUndefined();
    expect(findActionResourceTypes('relays:CreateRelay')).toBeUndefined();
    expect(IAM.catalog.isKnownAction('relays:*')).toBe(false);
  });
});

describe('loadIamRegistrationConfig', () => {
  test('returns nothing when the variable is unset', () => {
    expect(loadIamRegistrationConfig({ env: {} })).toEqual({
      types: [],
      modules: [],
    });
  });

  test('reads the file the variable names', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iam-reg-'));
    const file = path.join(dir, 'iam.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ types: TYPES, modules: [RELAYS] })
    );

    const {
      modules: [registration],
    } = loadIamRegistrationConfig({
      env: { [IAM_REGISTRATIONS_CONFIG_ENV]: file },
    });

    expect(registration.module).toBe('relays');
  });

  // The smoke stack mounts both files at boot, where a refusal stops the server.
  test('the smoke stack registrations load in boot order', () => {
    const mocks = path.join(__dirname, '../../../../../../tests/mocks');
    const registrations = loadIamRegistrationConfig({
      env: {
        [IAM_REGISTRATIONS_CONFIG_ENV]: path.join(
          mocks,
          'iamRegistrations.json'
        ),
      },
    });
    registerIamRegistrations({ registrations });
    try {
      const { registrations: formationTypes } = loadFormationResourceTypeConfig(
        {
          builtInTypes: builtInResourceTypes(),
          env: {
            [FORMATION_RESOURCE_TYPES_CONFIG_ENV]: path.join(
              mocks,
              'formationResourceTypes.json'
            ),
            FORMATION_HANDLER_SECRET: 'smoke',
          },
        }
      );
      expect(
        formationTypes.map(({ name }) => {
          return name;
        })
      ).toEqual(['smoke_relay']);
    } finally {
      unregisterIamRegistrations({
        modules: ['smoke-relays'],
        types: ['smoke_relay'],
      });
    }
  });

  test('fails on a file that is not JSON', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iam-reg-'));
    const file = path.join(dir, 'iam.json');
    fs.writeFileSync(file, '{');

    expect(() => {
      return loadIamRegistrationConfig({
        env: { [IAM_REGISTRATIONS_CONFIG_ENV]: file },
      });
    }).toThrow('Could not load IAM registrations config');
  });
});

describe('parseDenialCodes', () => {
  const parseCodes = (config: unknown) => {
    return parseDenialCodes({ config, source: 'cfg' });
  };

  test('returns each declared code with its hint', () => {
    const codes = parseCodes({
      denial_codes: [{ code: 'PLAN_REQUIRED', hint: 'Upgrade the plan.' }],
    });

    expect([...codes]).toEqual([['PLAN_REQUIRED', 'Upgrade the plan.']]);
  });

  test.each([null, {}])('declares nothing for %p', (config) => {
    expect(parseCodes(config).size).toBe(0);
  });

  test.each([
    [{ denial_codes: {} }, '`denial_codes` must be an array'],
    [{ denial_codes: ['X'] }, 'denial_codes[0] must be an object'],
    [{ denial_codes: [{ code: 'lower', hint: 'h' }] }, '.code must match'],
    [{ denial_codes: [{ hint: 'h' }] }, '.code must match'],
    [
      { denial_codes: [{ code: 'FORBIDDEN', hint: 'h' }] },
      "'FORBIDDEN' is already defined",
    ],
    [
      {
        denial_codes: [
          { code: 'PLAN_REQUIRED', hint: 'h' },
          { code: 'PLAN_REQUIRED', hint: 'h' },
        ],
      },
      "denial_codes[1].code 'PLAN_REQUIRED' is already defined",
    ],
    [
      { denial_codes: [{ code: 'PLAN_REQUIRED', hint: ' ' }] },
      '.hint must be a non-empty string',
    ],
    [
      { denial_codes: [{ code: 'PLAN_REQUIRED' }] },
      '.hint must be a non-empty string',
    ],
  ])('rejects %j', (config, message) => {
    expect(() => {
      return parseCodes(config);
    }).toThrow(message);
  });
});

describe.each(
  Object.entries(ORGANIZATION_REFUSAL_KEYS) as Array<
    [OrganizationRefusalMetric, string]
  >
)('parseOrganizationQuotaRefusals: %s', (metric, key) => {
  const parseRefusal = (config: unknown) => {
    return parseOrganizationQuotaRefusals({ config, source: 'cfg' })[metric];
  };
  const REFUSAL = {
    code: 'PLAN_LIMIT_REACHED',
    status: 403,
    hint: 'Upgrade the plan.',
  };

  test('returns the registered refusal with its meta', () => {
    expect(
      parseRefusal({
        [key]: {
          ...REFUSAL,
          meta: { resource: 'storage' },
        },
      })
    ).toEqual({ ...REFUSAL, meta: { resource: 'storage' } });
  });

  test.each([null, {}])('registers nothing for %p', (config) => {
    expect(parseRefusal(config)).toBeNull();
  });

  test.each([
    [[], `${key} must be an object`],
    [{ ...REFUSAL, code: 'lower' }, '.code must match'],
    [{ ...REFUSAL, code: 'FORBIDDEN' }, "'FORBIDDEN' is already defined"],
    [{ ...REFUSAL, status: 500 }, '.status must be an integer from 400 to 499'],
    [{ ...REFUSAL, status: '403' }, '.status must be an integer'],
    [{ ...REFUSAL, hint: ' ' }, '.hint must be a non-empty string'],
    [{ ...REFUSAL, meta: [] }, '.meta must be an object'],
    [{ ...REFUSAL, meta: { used: 'x' } }, ".meta key 'used'"],
    [{ ...REFUSAL, meta: { Resource: 'x' } }, ".meta key 'Resource'"],
    [{ ...REFUSAL, meta: { resource: 1 } }, '.meta.resource must be a string'],
  ])('rejects %j', (entry, message) => {
    expect(() => {
      return parseRefusal({ [key]: entry });
    }).toThrow(message);
  });
});

describe('initIamRegistrations', () => {
  afterEach(() => {
    delete process.env[IAM_REGISTRATIONS_CONFIG_ENV];
    unregisterIamRegistrations({
      modules: ['relays'],
      types: ['relay', 'top_up'],
    });
    declareDenialCodes({ codes: new Map() });
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  test('registers the modules and denial codes the configured file declares', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iam-reg-'));
    const file = path.join(dir, 'iam.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        types: TYPES,
        modules: [RELAYS],
        denial_codes: [{ code: 'PLAN_REQUIRED', hint: 'Upgrade the plan.' }],
        organization_storage_refusal: {
          code: 'PLAN_LIMIT_REACHED',
          status: 403,
          hint: 'Upgrade the plan.',
        },
        organization_runs_refusal: {
          code: 'PLAN_LIMIT_REACHED',
          status: 403,
          hint: 'Upgrade for more runs.',
          meta: { resource: 'runs' },
        },
      })
    );
    process.env[IAM_REGISTRATIONS_CONFIG_ENV] = file;

    initIamRegistrations();

    expect(IAM.catalog.isKnownAction('relays:*')).toBe(true);
    expect(isDeclaredDenialCode('PLAN_REQUIRED')).toBe(true);
    expect(organizationQuotaRefusal({ metric: 'storage_bytes' })?.code).toBe(
      'PLAN_LIMIT_REACHED'
    );
    expect(organizationQuotaRefusal({ metric: 'runs' })).toEqual({
      code: 'PLAN_LIMIT_REACHED',
      status: 403,
      hint: 'Upgrade for more runs.',
      meta: { resource: 'runs' },
    });
  });

  test('declares no denial code when no file is configured', () => {
    declareDenialCodes({ codes: new Map([['PLAN_REQUIRED', 'h']]) });

    initIamRegistrations();

    expect(isDeclaredDenialCode('PLAN_REQUIRED')).toBe(false);
    expect(organizationQuotaRefusal({ metric: 'storage_bytes' })).toBeNull();
    expect(organizationQuotaRefusal({ metric: 'runs' })).toBeNull();
  });
});
