/**
 * Built-in modules a deployment turns on. One that is off is not built in: its
 * routes, specs, MCP tools, actions and SRN types are absent, so a deployment
 * may register modules of its own under those names.
 */
const OPTIONAL_MODULES: readonly { env: string; modules: string[] }[] = [
  {
    env: 'NATURALI_ENGINE_CHANNELS_ENABLED',
    modules: ['channels', 'channel-routes', 'addresses', 'channel-imports'],
  },
];

const readSwitch = (env: string): boolean => {
  const value = process.env[env];
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error(`${env} must be 'true' or 'false', not '${value}'.`);
};

/** Read by `loadBootConfig`, so a malformed switch fails boot. */
export const readOptionalModules = (): void => {
  for (const { env } of OPTIONAL_MODULES) readSwitch(env);
};

/**
 * Whether this deployment builds in the module, named as its permission and
 * spec files are. A module no switch names always is.
 */
export const isModuleBuiltIn = (module: string): boolean => {
  const optional = OPTIONAL_MODULES.find(({ modules }) => {
    return modules.includes(module);
  });
  return optional === undefined || readSwitch(optional.env);
};
