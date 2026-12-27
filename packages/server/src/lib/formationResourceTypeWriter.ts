/**
 * What a registered formation type does when written, as its registration
 * declares it: the action each lifecycle request takes, and the actions each
 * property carries, on the resource it names or keyed by its value. The runtime asserts all of them for the
 * deployer before calling the handler, which does no authorization of its own.
 */
import { DomainError } from '../errors';
import { isObjectRecord } from './openapiSchemaFields';
import { isSrnId, isSrnTypeName } from './srn';
import {
  nestingParentType,
  projectPlacementError,
  type SrnParent,
} from './srnNames';
import { WHOLE_ROOT } from './srnRegistry';
import type { CarriedAction } from './writerRule';

const ACTION_PATTERN = /^[a-z][a-z0-9-]*:[A-Z][A-Za-z0-9]*$/;
/** `default.agent_id`, `tools[]`, `routes[].agent_id`. */
const PROPERTY_PATTERN =
  /^[a-z_][a-z0-9_]*(\[\])?(\.[a-z_][a-z0-9_]*(\[\])?)*$/;

export const WRITER_REQUESTS = ['create', 'update', 'delete'] as const;

export type WriterRequest = (typeof WRITER_REQUESTS)[number];

export type KeyedAction = { action: string; resourceType: string };

/** `parent`: for a nested type, the property holding its parent's id. */
type NamingProperty = KeyedAction & { property: string; parent?: string };

/**
 * A property naming a resource carries `action` on it; one keyed `byValue`
 * carries each key's actions on the whole type (`*`: the whole project), and
 * accepts no other value.
 */
export type CarriedProperty =
  | NamingProperty
  | { property: string; byValue: ReadonlyMap<string, readonly KeyedAction[]> };

export type FormationTypeWriter = {
  /** The SRN type the lifecycle actions are checked on. */
  resourceType: string;
  actions: Readonly<Record<WriterRequest, string>>;
  carries: readonly CarriedProperty[];
};

type Fail = (message: string) => never;

const readAction = (args: { value: unknown; at: string; fail: Fail }) => {
  if (typeof args.value === 'string' && ACTION_PATTERN.test(args.value)) {
    return args.value;
  }
  return args.fail(
    `${args.at} must be an IAM action <module>:<Operation>, got '${String(args.value)}'`
  );
};

const readResourceType = (args: { value: unknown; at: string; fail: Fail }) => {
  if (
    typeof args.value === 'string' &&
    isSrnTypeName({ value: args.value, qualified: true })
  ) {
    return args.value;
  }
  return args.fail(`${args.at} must be an SRN resource type`);
};

const readKeyedActions = (args: {
  value: unknown;
  at: string;
  fail: Fail;
}): KeyedAction[] => {
  if (!Array.isArray(args.value)) {
    return args.fail(`${args.at} must be an array of actions`);
  }
  return args.value.map((entry, index) => {
    const at = `${args.at}[${index}]`;
    const record = isObjectRecord(entry) ? entry : {};
    return {
      action: readAction({
        value: record.action,
        at: `${at}.action`,
        fail: args.fail,
      }),
      // A keyed action names no resource, so it may be checked on the whole
      // project; registration still refuses one `iam/check` does not answer.
      resourceType:
        record.resource_type === WHOLE_ROOT
          ? WHOLE_ROOT
          : readResourceType({
              value: record.resource_type,
              at: `${at}.resource_type`,
              fail: args.fail,
            }),
    };
  });
};

const readByValue = (args: {
  value: unknown;
  at: string;
  fail: Fail;
}): ReadonlyMap<string, readonly KeyedAction[]> => {
  if (!isObjectRecord(args.value) || Object.keys(args.value).length === 0) {
    return args.fail(
      `${args.at}.by_value must map each accepted value to its actions`
    );
  }
  return new Map(
    Object.entries(args.value).map(([key, actions]) => {
      return [
        key,
        readKeyedActions({
          value: actions,
          at: `${args.at}.by_value.${key}`,
          fail: args.fail,
        }),
      ];
    })
  );
};

/** A path into the properties whose root the schema declares. */
const readPropertyPath = (args: {
  value: unknown;
  at: string;
  properties: ReadonlySet<string>;
  fail: Fail;
}): string => {
  const { value, at, fail } = args;
  if (typeof value !== 'string' || !PROPERTY_PATTERN.test(value)) {
    return fail(`${at} must be a path such as \`tools[]\``);
  }
  const root = value.split(/[.[]/)[0];
  if (!args.properties.has(root)) {
    return fail(`${at} names '${root}', which the schema does not declare`);
  }
  return value;
};

const readParent = (
  args: Parameters<typeof readPropertyPath>[0]
): string | undefined => {
  if (args.value === undefined) return undefined;
  const path = readPropertyPath(args);
  if (!path.includes('[]')) return path;
  return args.fail(`${args.at} names one parent, so its path takes no \`[]\``);
};

const parseCarried = (args: {
  entry: unknown;
  at: string;
  properties: ReadonlySet<string>;
  fail: Fail;
}): CarriedProperty => {
  const { at, properties, fail } = args;
  const record = isObjectRecord(args.entry) ? args.entry : {};
  const property = readPropertyPath({
    value: record.property,
    at: `${at}.property`,
    properties,
    fail,
  });
  if ('by_value' in record) {
    if ('action' in record || 'resource_type' in record) {
      return fail(
        `${at} declares either \`action\` and \`resource_type\` or \`by_value\``
      );
    }
    if ('parent' in record) {
      return fail(
        `${at}.parent goes with \`action\`: a \`by_value\` action is checked on the whole type`
      );
    }
    return {
      property,
      byValue: readByValue({ value: record.by_value, at, fail }),
    };
  }
  const parent = readParent({
    value: record.parent,
    at: `${at}.parent`,
    properties,
    fail,
  });
  return {
    property,
    ...(parent === undefined ? {} : { parent }),
    action: readAction({ value: record.action, at: `${at}.action`, fail }),
    resourceType: readResourceType({
      value: record.resource_type,
      at: `${at}.resource_type`,
      fail,
    }),
  };
};

const parseCarries = (args: {
  value: unknown;
  properties: ReadonlySet<string>;
  fail: Fail;
}): CarriedProperty[] => {
  if (args.value === undefined) return [];
  if (!Array.isArray(args.value)) {
    return args.fail('`writer.carries` must be an array');
  }
  return args.value.map((entry, index) => {
    return parseCarried({
      entry,
      at: `\`writer.carries[${index}]\``,
      properties: args.properties,
      fail: args.fail,
    });
  });
};

/** Required: a registered type with no declaration could act unchecked. */
export const parseFormationTypeWriter = (args: {
  value: unknown;
  properties: ReadonlySet<string>;
  fail: Fail;
}): FormationTypeWriter => {
  const { value, fail } = args;
  if (!isObjectRecord(value)) {
    return fail(
      '`writer` is required: the actions its create, update and delete take, and what its properties carry'
    );
  }
  const actions = Object.fromEntries(
    WRITER_REQUESTS.map((request) => {
      return [
        request,
        readAction({
          value: value[request],
          at: `\`writer.${request}\``,
          fail,
        }),
      ];
    })
  ) as Record<WriterRequest, string>;
  return {
    resourceType: readResourceType({
      value: value.resource_type,
      at: '`writer.resource_type`',
      fail,
    }),
    actions,
    carries: parseCarries({
      value: value.carries,
      properties: args.properties,
      fail,
    }),
  };
};

/** Every value at `path`; `[]` descends into each element of an array. */
const valuesAt = (value: unknown, path: string[]): unknown[] => {
  if (path.length === 0) return [value];
  if (value === undefined || value === null) return [];
  const [head, ...rest] = path;
  const isList = head.endsWith('[]');
  const key = isList ? head.slice(0, -2) : head;
  if (!isObjectRecord(value)) return [value];
  const next = value[key];
  if (!isList) return valuesAt(next, rest);
  if (next === undefined || next === null) return [];
  if (!Array.isArray(next)) return [next];
  return next.flatMap((item) => {
    return valuesAt(item, rest);
  });
};

/** `value` as an id a name can hold, or the refusal naming its property. */
const readCarriedId = (args: {
  value: unknown;
  property: string;
  type: string;
}): string => {
  if (typeof args.value === 'string' && isSrnId(args.value)) return args.value;
  throw new DomainError(
    'VALIDATION_FAILED',
    `\`${args.property}\` must name a ${args.type} by id.`
  );
};

const parentOfCarried = (args: {
  properties: Record<string, unknown>;
  carried: NamingProperty;
}): SrnParent | undefined => {
  const { parent: property, resourceType } = args.carried;
  const type = nestingParentType(resourceType);
  if (property === undefined || type === undefined) return undefined;
  const [value] = valuesAt(args.properties, property.split('.'));
  return { type, id: readCarriedId({ value, property, type }) };
};

const actionsCarriedBy = (args: {
  properties: Record<string, unknown>;
  carried: CarriedProperty;
}): CarriedAction[] => {
  const { carried } = args;
  const values = valuesAt(args.properties, carried.property.split('.'));
  return values.flatMap((value): CarriedAction[] => {
    if (value === undefined || value === null) return [];
    if ('byValue' in carried) {
      const keyed =
        typeof value === 'string' ? carried.byValue.get(value) : undefined;
      if (keyed === undefined) {
        throw new DomainError(
          'VALIDATION_FAILED',
          `\`${carried.property}\` does not accept '${String(value)}'.`
        );
      }
      return keyed.map(({ action, resourceType }) => {
        return { action, resourceType };
      });
    }
    const { action, resourceType, property } = carried;
    const parent = parentOfCarried({ properties: args.properties, carried });
    return [
      {
        action,
        resourceType,
        ...(parent ? { parent } : {}),
        resourceId: readCarriedId({ value, property, type: resourceType }),
      },
    ];
  });
};

/**
 * What a lifecycle request to a registered type performs: its own action, on
 * the resource or the whole type, and every action its properties carry. A
 * handler's id no name can hold is checked on the type, which allows no more.
 */
export const carriedActionsOfRegisteredWrite = (args: {
  writer: FormationTypeWriter;
  request: WriterRequest;
  physicalResourceId?: string;
  properties?: Record<string, unknown>;
}): CarriedAction[] => {
  const { writer, physicalResourceId: id } = args;
  const own: CarriedAction = {
    action: writer.actions[args.request],
    resourceType: writer.resourceType,
    ...(id !== undefined && isSrnId(id) ? { resourceId: id } : {}),
  };
  const properties = args.properties ?? {};
  return [
    own,
    ...writer.carries.flatMap((carried) => {
      return actionsCarriedBy({ properties, carried });
    }),
  ];
};

/** Each action a declaration names, with the SRN type it is checked on. */
export const declaredActionsOf = (
  writer: FormationTypeWriter
): Array<{ action: string; resourceType: string }> => {
  return [
    ...WRITER_REQUESTS.map((request) => {
      return {
        action: writer.actions[request],
        resourceType: writer.resourceType,
      };
    }),
    ...writer.carries.flatMap((carried): KeyedAction[] => {
      if ('byValue' in carried) return [...carried.byValue.values()].flat();
      return [{ action: carried.action, resourceType: carried.resourceType }];
    }),
  ];
};

/** Why the check of `item` could name no resource, or `null` when it can. */
const unnameableItem = (
  item: KeyedAction & { parent?: string; own?: true }
): string | null => {
  const { resourceType: type, parent, own } = item;
  const parentType = nestingParentType(type);
  if (parent !== undefined && parentType === undefined) {
    return `\`parent\` is for a type that sits under one other type, which '${type}' does not`;
  }
  const error = projectPlacementError({
    projectId: 'project',
    type,
    id: 'id',
    parent: parent && parentType ? { type: parentType, id: 'id' } : undefined,
  });
  if (error === null || parent !== undefined) return error;
  if (own) return `${error}, where an update and a delete name it`;
  return parentType === undefined
    ? error
    : `${error}; \`parent\` must name the property holding its ${parentType}'s id`;
};

/** The first action whose resource no deploy could name, or `null`. */
export const unnameableWriterItem = (
  writer: FormationTypeWriter
): string | null => {
  const { resourceType, actions, carries } = writer;
  const items = [
    { action: actions.update, resourceType, own: true as const },
    ...carries.flatMap((carried) => {
      return 'byValue' in carried ? [] : [carried];
    }),
  ];
  for (const item of items) {
    const error = unnameableItem(item);
    if (error === null) continue;
    return `checks ${item.action} on one '${item.resourceType}': ${error}`;
  }
  return null;
};
