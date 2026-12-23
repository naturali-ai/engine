import { parseFormationResourceTypeConfig } from 'src/lib/formationResourceTypeConfig';

// The attributes a registration declares its handler's `read` publishes,
// parsed at boot, where a malformed declaration is a hard failure.

const ENV = { RELAY_HANDLER_SECRET: 'shhh' };

const entry = (extra: Record<string, unknown>) => {
  return {
    name: 'relay',
    handler: {
      url: 'https://platform.internal/v1/formation-resources',
      secret_env: 'RELAY_HANDLER_SECRET',
    },
    capabilities: ['read'],
    writer: {
      resource_type: 'webhook',
      create: 'webhooks:CreateWebhook',
      update: 'webhooks:UpdateWebhook',
      delete: 'webhooks:DeleteWebhook',
    },
    schema: { type: 'object', properties: { name: { type: 'string' } } },
    ...extra,
  };
};

const parse = (extra: Record<string, unknown>) => {
  return parseFormationResourceTypeConfig({
    config: { resource_types: [entry(extra)] },
    builtInTypes: new Set(['agent']),
    env: ENV,
    source: 'types.json',
  });
};

const rejects = (extra: Record<string, unknown>, message: RegExp) => {
  expect(() => {
    return parse(extra);
  }).toThrow(message);
};

describe('a registration declaring its published attributes', () => {
  test('collects the declared names', () => {
    const [registration] = parse({ attributes: ['agent_id', 'url'] });
    expect([...(registration.attributes ?? [])]).toEqual(['agent_id', 'url']);
  });

  test('declares none when omitted, so any attribute is accepted', () => {
    const [registration] = parse({});
    expect(registration.attributes).toBeUndefined();
  });

  test('rejects a declaration that is not an array of non-empty strings', () => {
    const message =
      /resource_types\[0\]: `attributes` must be an array of non-empty strings/;
    rejects({ attributes: 'agent_id' }, message);
    rejects({ attributes: [1] }, message);
    rejects({ attributes: [''] }, message);
  });

  test('rejects a name declared twice', () => {
    rejects(
      { attributes: ['agent_id', 'agent_id'] },
      /`attributes` names 'agent_id' more than once/
    );
  });

  test('rejects a declaration on a type without the `read` capability, which publishes nothing', () => {
    rejects(
      { capabilities: [], attributes: ['agent_id'] },
      /`attributes` needs the `read` capability/
    );
  });
});
