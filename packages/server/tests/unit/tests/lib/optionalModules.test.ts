import type { App } from '@ttoss/http-server';
import type * as BootConfig from 'src/lib/bootConfig';
import type * as EventCatalog from 'src/lib/eventCatalog';
import type * as FormationsRegistry from 'src/lib/formationsRegistry';
import type * as IamRegistrations from 'src/lib/iamRegistrations';
import type * as OpenapiSpec from 'src/lib/openapiSpec';
import type * as PermissionCatalog from 'src/lib/permissionCatalog';
import type * as QueueRegistry from 'src/lib/queue/registry';
import type * as QuotaShape from 'src/lib/quotaShape';
import request from 'supertest';

import { writeChannelRegistrations } from '../../fixtures/deploymentChannelRegistrations';

// The switch is read while the server's modules load, so each test boots a
// module graph of its own: a `lib/` test per the keep-list rule.

const SWITCH = 'NATURALI_ENGINE_CHANNELS_ENABLED';

const ROUTES = [
  '/api/v1/channels',
  '/api/v1/channel-kinds',
  '/api/v1/channel-routes',
  '/api/v1/addresses',
];

const HOOK = '/hooks/channels/unknown';
const HOOK_ANSWER = 'RESOURCE_NOT_FOUND';

const channelQueues = (names: string[]): string[] => {
  return names.filter((name) => {
    return name.startsWith('channel');
  });
};

const environment = { ...process.env };

/** What a server started with `env` has loaded, before it touches a database. */
const boot = (env: Record<string, string | undefined>) => {
  jest.resetModules();
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const { app } = jest.requireActual<{ app: App }>('src/app');
  const { loadBootConfig } =
    jest.requireActual<typeof BootConfig>('src/lib/bootConfig');
  loadBootConfig();
  return {
    client: request(app.callback()),
    catalog: jest.requireActual<typeof PermissionCatalog>(
      'src/lib/permissionCatalog'
    ),
    events: jest.requireActual<typeof EventCatalog>('src/lib/eventCatalog'),
    queues: jest
      .requireActual<typeof QueueRegistry>('src/lib/queue/registry')
      .registeredConsumers()
      .map(({ queue }) => {
        return queue.name;
      }),
    quotas: jest.requireActual<typeof QuotaShape>('src/lib/quotaShape'),
    formations: jest.requireActual<typeof FormationsRegistry>(
      'src/lib/formationsRegistry'
    ),
    spec: jest.requireActual<typeof OpenapiSpec>('src/lib/openapiSpec'),
    iam: jest.requireActual<typeof IamRegistrations>(
      'src/lib/iamRegistrations'
    ),
  };
};

const statuses = async (client: ReturnType<typeof boot>['client']) => {
  const answered: number[] = [];
  for (const route of ROUTES) answered.push((await client.get(route)).status);
  return answered;
};

const CHANNELS_QUOTA = {
  scope: 'project',
  metric: 'channels',
  window: 'current',
  mode: 'enforce',
  limit: 1,
};

/** Each `$ref` of the served document that names no component of it. */
const danglingRefs = (spec: ReturnType<typeof boot>['spec']): string[] => {
  const document = spec.getMergedOpenApiSpec();
  const refs = JSON.stringify(document).matchAll(
    /"\$ref":"[^"]*#\/components\/schemas\/(\w+)"/g
  );
  return [...refs].flatMap(([, name]) => {
    return name in document.components.schemas ? [] : [name];
  });
};

afterEach(() => {
  process.env = { ...environment };
  jest.resetModules();
});

describe('the channel modules', () => {
  test.each([undefined, 'false'])(
    'are not built in when the switch is %s',
    async (value) => {
      const { catalog, client, events, formations, queues, quotas, spec } =
        boot({
          [SWITCH]: value,
        });

      expect(await statuses(client)).toEqual([404, 404, 404, 404]);
      expect((await client.post(HOOK)).status).toBe(404);
      expect(queues).toEqual(expect.arrayContaining(['orchestration_runs']));
      expect(channelQueues(queues)).toEqual([]);
      const paths = Object.keys(spec.getMergedOpenApiSpec().paths);
      expect(paths).toContain('/api/v1/agents');
      expect(
        paths.filter((path) => {
          return /channel|address/.test(path);
        })
      ).toEqual([]);
      const modules = catalog.listModuleNames();
      expect(modules.has('agents')).toBe(true);
      expect(modules.has('channels')).toBe(false);
      expect(modules.has('channel-routes')).toBe(false);
      expect(modules.has('addresses')).toBe(false);
      expect(modules.has('channel-imports')).toBe(false);
      const imported = await client.put('/api/v1/channel-imports/chan_1');
      expect(imported.status).toBe(404);
      expect(formations.supportedResourceTypes().has('channel')).toBe(false);
      expect(events.isCatalogNamespace('agents')).toBe(true);
      expect(events.isCatalogNamespace('channels')).toBe(false);
      expect(quotas.validateQuotaShape(CHANNELS_QUOTA)).toMatch(
        /^metric must be one of/
      );
      expect(danglingRefs(spec)).toEqual([]);
    }
  );

  test('leave their names, formation type and events to a deployment that registers its own', async () => {
    const { client, events, formations, iam } = boot({
      [SWITCH]: undefined,
      ...writeChannelRegistrations(),
    });

    expect(await statuses(client)).toEqual([404, 404, 404, 404]);
    expect(formations.builtInResourceTypes().has('channel')).toBe(false);
    expect(formations.supportedResourceTypes().has('channel')).toBe(true);
    expect(
      events.eventReadAction({
        type: 'messages.received',
        resourceType: 'session',
      })
    ).toBe('channels:ListChannelConversationMessages');
    for (const [action, type] of [
      ['channels:GetChannelConversation', 'session'],
      ['channel-routes:ReplaceChannelRoute', 'channel_route'],
      ['channel-kinds:ListChannelKinds', 'channel_kind'],
      ['addresses:SetAddress', 'address'],
    ]) {
      const found = iam.findActionResourceTypes(action);
      expect(found?.registered).toBe(true);
      expect([...(found?.types ?? [])]).toContain(type);
    }
  });

  test('are served when the switch is on', async () => {
    const { catalog, client, events, formations, queues, quotas } = boot({
      [SWITCH]: 'true',
    });

    expect(await statuses(client)).toEqual([401, 401, 401, 401]);
    // The kind is unknown; the route is what answers.
    expect((await client.post(HOOK)).body.error.code).toBe(HOOK_ANSWER);
    expect(channelQueues(queues).sort()).toEqual([
      'channel_deliveries',
      'channel_inbound',
      'channel_turns',
    ]);
    expect(catalog.listModuleNames().has('channels')).toBe(true);
    expect(formations.builtInResourceTypes().has('channel')).toBe(true);
    expect(events.listCatalogEventTypes()).toEqual(
      expect.arrayContaining([
        'channels.message_received',
        'channels.turn_refused',
        'channels.delivery_failed',
      ])
    );
    expect(quotas.validateQuotaShape(CHANNELS_QUOTA)).toBeNull();
  });

  test('leave an event named as theirs to a deployment that registers it', () => {
    const { events } = boot({ [SWITCH]: 'false' });
    const event = {
      event: 'channels.message_received',
      resourceType: 'channel',
      readAction: 'channels:GetChannel',
      description: '',
    } as EventCatalog.RegisteredEvent;

    expect(() => {
      events.registerEvents({ events: [event] });
    }).not.toThrow();
  });

  test('refuse to boot on a switch that is neither true nor false', () => {
    expect(() => {
      boot({ [SWITCH]: 'yes' });
    }).toThrow(`${SWITCH} must be 'true' or 'false', not 'yes'.`);
  });
});
