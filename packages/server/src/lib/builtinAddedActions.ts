/**
 * Resolving and calling the actions a deployment adds to `builtin`
 * (`builtinActionCatalog.ts`): each is a tool its registered MCP server
 * serves, reached through `postMcp`, so every request carries the signed tool
 * assertion, and described by that server's listing.
 */
import type { Tool } from 'ai';
import createDebug from 'debug';

import { buildMcpToolExecute, resolveMcpTools } from './agentToolResolverMcp';
import {
  builtinActionToolName,
  findBuiltinAction,
} from './builtinActionCatalog';
import { pinBuiltinProject } from './builtinProjectPin';
import type { LogToolCallingError } from './externalToolCall';
import { fetchMcpToolListing } from './mcpToolListing';
import { openMcpTransport } from './mcpTransport';
import {
  mergePresetParameters,
  presetParametersForAction,
  presetsDeclaredBy,
} from './toolPresetParameters';
import { resolvePresetParametersForCall } from './toolTemplates';
import type { ToolExecutionMeter } from './usageToolRecording';

const log = createDebug('naturali-engine:tools');

type AddedBinding = {
  meter: ToolExecutionMeter;
  toolContext?: Record<string, string>;
  contextKeys?: string[] | null;
};

const openTransport = (args: AddedBinding & { url: string }) => {
  return openMcpTransport({
    mcp: { url: args.url },
    meter: args.meter,
    toolContext: args.toolContext,
    contextKeys: args.contextKeys,
    trust: 'catalog',
  });
};

/**
 * An added action whose call first refuses a preset or argument naming a
 * project other than its tool's; the pin itself rides on its presets.
 */
const refusingOtherProjects = (args: {
  tool: Tool;
  action: string;
  projectPublicId: string;
  presetParameters: Record<string, unknown> | null;
  toolContext?: Record<string, string>;
}): Tool => {
  const { execute } = args.tool;
  if (!execute) return args.tool;
  return {
    ...args.tool,
    execute: (input, options) => {
      pinBuiltinProject({
        projectPublicId: args.projectPublicId,
        presetParameters: resolvePresetParametersForCall({
          presetParameters: args.presetParameters,
          toolContext: args.toolContext,
          toolName: args.action,
        }),
        input,
      });
      return execute(input, options);
    },
  };
};

/**
 * The added actions among a `builtin` tool's `actions`, each named
 * `<toolName>_<action>` like a native one; `resolveNaturaliEngineTools` resolves the
 * native ones. Each runs in the tool's project (`builtinProjectPin.ts`).
 */
export const resolveAddedBuiltinActions = async (
  args: AddedBinding & {
    toolName: string;
    projectPublicId: string;
    actions: string[];
    presetParameters?: Record<string, unknown> | null;
    presetParametersByAction?: object | null;
    logToolCallingError: LogToolCallingError;
    reportResolutionFailure?: (args: { reason: string }) => void;
  }
): Promise<Record<string, Tool>> => {
  const added = args.actions.flatMap((name) => {
    const found = findBuiltinAction(name);
    return found?.kind === 'added' ? [found] : [];
  });
  if (added.length === 0) return {};
  // The catalog adds actions from one server.
  const { url } = added[0];
  const names = added.map((found) => {
    return found.name;
  });
  log(
    'resolveAddedBuiltinActions: tool=%s url=%s actions=%o',
    args.toolName,
    url,
    names
  );
  const storedPresets = new Map(
    names.map((action) => {
      return [
        action,
        presetParametersForAction({
          presetParameters: args.presetParameters,
          presetParametersByAction: args.presetParametersByAction,
          action,
        }),
      ];
    })
  );
  const pin = pinBuiltinProject({ projectPublicId: args.projectPublicId });
  const resolved = await resolveMcpTools({
    transport: await openTransport({ ...args, url }),
    typedTool: {
      actions: names,
      presetParametersByAction: Object.fromEntries(
        names.map((action) => {
          return [action, { ...storedPresets.get(action), ...pin }];
        })
      ),
    },
    meter: args.meter,
    toolContext: args.toolContext,
    logToolCallingError: args.logToolCallingError,
    reportResolutionFailure: args.reportResolutionFailure,
  });
  return Object.fromEntries(
    Object.entries(resolved).map(([action, tool]) => {
      return [
        builtinActionToolName({ toolName: args.toolName, action }),
        refusingOtherProjects({
          tool,
          action,
          projectPublicId: args.projectPublicId,
          presetParameters: storedPresets.get(action) ?? null,
          toolContext: args.toolContext,
        }),
      ];
    })
  );
};

/**
 * One direct call of an added action, its presets already merged into
 * `input`, with `pin` over them where the action's listed schema declares it.
 */
export const callAddedBuiltinAction = async (
  args: AddedBinding & {
    url: string;
    action: string;
    input: Record<string, unknown>;
    pin: Record<string, unknown>;
    logToolCallingError: LogToolCallingError;
    abortSignal?: AbortSignal;
  }
): Promise<unknown> => {
  log('callAddedBuiltinAction: url=%s action=%s', args.url, args.action);
  const transport = await openTransport(args);
  const listing = await fetchMcpToolListing({
    transport,
    logToolCallingError: args.logToolCallingError,
  });
  const listed = listing?.find((mcpTool) => {
    return mcpTool.name === args.action;
  });
  return buildMcpToolExecute({
    transport,
    mcpToolName: args.action,
    meter: args.meter,
    logToolCallingError: args.logToolCallingError,
  })(
    mergePresetParameters({
      presetParameters: presetsDeclaredBy({
        presetParameters: args.pin,
        schema: listed?.inputSchema,
      }),
      input: args.input,
    }),
    { abortSignal: args.abortSignal }
  );
};
