import { DomainError } from '../errors';
import type {
  ChannelActionName,
  ChannelConfigKey,
  ChannelConfigKeySchema,
  ChannelDefinition,
} from './channelDefinition';
import { isPlainObject } from './plainObject';

/** The `config` keys every kind reads, at the top of the bag. */
const SHARED_CONFIG_KEYS: readonly ChannelConfigKey[] = [
  {
    name: 'connection_notice',
    schema: { type: 'boolean' },
    actions: ['agent'],
  },
];

const unknownKey = (args: { key: string; why: string }): DomainError => {
  return new DomainError(
    'UNKNOWN_CONFIG_KEY',
    `\`config\` key \`${args.key}\` ${args.why}.`,
    { key: args.key }
  );
};

/** A dotted name is how a nested key is spoken of, never a key itself. */
const dottedKey = (key: string): DomainError => {
  const nested = key.split('.').reduceRight((inner, segment) => {
    return `{ ${JSON.stringify(segment)}: ${inner} }`;
  }, '…');
  return unknownKey({ key, why: `is written nested: \`${nested}\`` });
};

const conforms = (args: {
  schema: ChannelConfigKeySchema;
  value: unknown;
}): boolean => {
  const { schema, value } = args;
  switch (schema.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return (
        typeof value === 'string' && (schema.enum?.includes(value) ?? true)
      );
    case 'array':
      return (
        Array.isArray(value) &&
        value.every((item) => {
          return typeof item === 'string';
        })
      );
  }
};

const assertEntries = (args: {
  keys: readonly ChannelConfigKey[];
  entries: [string, unknown][];
  prefix: string;
  action: ChannelActionName;
}): void => {
  for (const [name, value] of args.entries) {
    const key = `${args.prefix}${name}`;
    if (name.includes('.')) throw dottedKey(key);
    const known = args.keys.find((candidate) => {
      return candidate.name === name;
    });
    if (!known) {
      throw unknownKey({ key, why: 'is not one this channel reads' });
    }
    if (!known.actions.includes(args.action)) {
      throw unknownKey({
        key,
        why: `is not read by a \`${args.action}\` action`,
      });
    }
    if (!conforms({ schema: known.schema, value })) {
      throw unknownKey({ key, why: 'has a value of the wrong shape' });
    }
  }
};

/** Refuses a key the kind and action do not read, so a misspelled one never fails open. */
export const assertActionConfig = (args: {
  definition: ChannelDefinition;
  action: ChannelActionName;
  config: Record<string, unknown>;
}): void => {
  const { kind, configKeys } = args.definition;
  const { [kind]: own, ...shared } = args.config;
  assertEntries({
    keys: SHARED_CONFIG_KEYS,
    entries: Object.entries(shared),
    prefix: '',
    action: args.action,
  });
  if (own === undefined) return;
  if (!isPlainObject(own)) {
    throw unknownKey({ key: kind, why: 'must be an object' });
  }
  assertEntries({
    keys: configKeys,
    entries: Object.entries(own),
    prefix: `${kind}.`,
    action: args.action,
  });
};

/** The keys a kind's actions read; `namespace` is the key of `config` they sit under. */
export const describeConfigKeys = (definition: ChannelDefinition) => {
  const describe = (args: {
    namespace: string | null;
    keys: readonly ChannelConfigKey[];
  }) => {
    return args.keys.map((key) => {
      return { namespace: args.namespace, ...key };
    });
  };
  return [
    ...describe({ namespace: null, keys: SHARED_CONFIG_KEYS }),
    ...describe({ namespace: definition.kind, keys: definition.configKeys }),
  ];
};
