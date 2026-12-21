/**
 * Deployment-registered playbook executor types: `playbook_executor_types` in
 * the `IAM_REGISTRATIONS_CONFIG` file. Each names a type an `execute` node's
 * executor may carry and the handler that resolves its `id` to an agent of
 * the project (`playbookExecutorResolution.ts`). Writable through no route:
 * the handler's URL and secret are deployment config, not a tenant's.
 */
import createDebug from 'debug';

import {
  type FormationHandlerConfig,
  parseHandler,
} from './formationResourceTypeConfig';
import { readIamRegistrationFile } from './iamRegistrations';
import { isObjectRecord } from './openapiSchemaFields';
import {
  BUILTIN_EXECUTOR_TYPES,
  isBuiltinExecutorType,
} from './playbookDefinition';
import { isSrnTypeName } from './srn';

const log = createDebug('naturali-engine:playbookExecutorTypes');

export type PlaybookExecutorTypeRegistration = {
  name: string;
  handler: FormationHandlerConfig;
};

const fail = (args: { source: string; message: string }): never => {
  throw new Error(
    `Invalid IAM registrations config (${args.source}): ${args.message}`
  );
};

const parseEntry = (args: {
  entry: unknown;
  at: string;
  seen: ReadonlySet<string>;
  env: Record<string, string | undefined>;
  source: string;
}): PlaybookExecutorTypeRegistration => {
  const { entry, at, seen, env, source } = args;
  if (!isObjectRecord(entry)) {
    return fail({ source, message: `${at} must be an object` });
  }
  const { name } = entry;
  if (
    typeof name !== 'string' ||
    !isSrnTypeName({ value: name, qualified: false })
  ) {
    return fail({ source, message: `${at}.name must be a type name` });
  }
  if (isBuiltinExecutorType(name)) {
    return fail({
      source,
      message: `${at}.name '${name}' is a built-in executor type`,
    });
  }
  if (seen.has(name)) {
    return fail({ source, message: `${at}.name '${name}' is listed twice` });
  }
  return {
    name,
    handler: parseHandler({
      handler: entry.handler,
      env,
      source,
      at: `${at}: `,
      fail,
    }),
  };
};

/** Pure over its inputs, so every rejection is reachable without a boot. */
export const parsePlaybookExecutorTypes = (args: {
  config: unknown;
  source: string;
  env: Record<string, string | undefined>;
}): PlaybookExecutorTypeRegistration[] => {
  const { source, env } = args;
  const value = isObjectRecord(args.config)
    ? args.config.playbook_executor_types
    : undefined;
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    return fail({
      source,
      message: '`playbook_executor_types` must be an array',
    });
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const registration = parseEntry({
      entry,
      at: `playbook_executor_types[${index}]`,
      seen,
      env,
      source,
    });
    seen.add(registration.name);
    return registration;
  });
};

let registered: ReadonlyMap<string, PlaybookExecutorTypeRegistration> =
  new Map();

/** Replaces every registration; `[]` unregisters, so tests leak none. */
export const registerPlaybookExecutorTypes = (args: {
  registrations: readonly PlaybookExecutorTypeRegistration[];
}): void => {
  registered = new Map(
    args.registrations.map((registration) => {
      return [registration.name, registration];
    })
  );
};

/** The registration of `type`; `undefined` for a built-in or unknown type. */
export const findPlaybookExecutorType = (
  type: string
): PlaybookExecutorTypeRegistration | undefined => {
  return registered.get(type);
};

/** Whether a node's executor may name `type`: a built-in or registered one. */
export const isPlaybookExecutorType = (type: string): boolean => {
  return isBuiltinExecutorType(type) || registered.has(type);
};

/** The types a node's executor may name, for a refusal's message. */
export const listPlaybookExecutorTypes = (): string[] => {
  return [...BUILTIN_EXECUTOR_TYPES, ...registered.keys()];
};

/** Called once at boot; any problem fails the boot. */
export const initPlaybookExecutorTypes = (): void => {
  const file = readIamRegistrationFile({ env: process.env });
  const registrations = file
    ? parsePlaybookExecutorTypes({ ...file, env: process.env })
    : [];
  registerPlaybookExecutorTypes({ registrations });
  log(
    'initPlaybookExecutorTypes: registered %d type(s): %s',
    registrations.length,
    registrations
      .map((registration) => {
        return registration.name;
      })
      .join(', ')
  );
};
