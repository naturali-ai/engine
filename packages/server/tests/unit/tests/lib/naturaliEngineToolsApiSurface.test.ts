import * as fs from 'node:fs';
import * as path from 'node:path';

import { operationIdToToolName } from '@ttoss/http-server-mcp-openapi';
import { load } from 'js-yaml';
import {
  naturaliEngineMcpTools,
  naturaliEngineTools,
} from 'src/lib/naturaliEngineTools';

/**
 * The generated client surfaces — MCP tools, the SDK, the CLI — wrap the REST
 * API, which lives entirely under `/api/v1`.
 *
 * `oauth.yaml` describes endpoints that do not: `/authorize`, `/token`,
 * `/register` and the two `.well-known` documents are mounted at the root by
 * `@ttoss/auth-core`, with paths the RFCs fix. They are in a spec so that a
 * client can *find* the flow, and wrapping them would be wrong rather
 * than merely useless: `/authorize` is a browser redirect with no response body
 * to return, and `/token` takes a form-encoded body that a JSON-shaped
 * generated caller cannot send. An agent handed a `naturali-engine`-namespaced tool for
 * either would be handed a broken one.
 *
 * So the rule is the path prefix, and it is checked rather than remembered —
 * the next spec that describes a root-level protocol endpoint inherits it.
 */
describe('generated tool surface covers the REST API only', () => {
  test('every tool targets a path under /api/v1', () => {
    const offenders = naturaliEngineTools
      .filter((tool) => {
        return !tool.pathTemplate.startsWith('/api/v1/');
      })
      .map((tool) => {
        return `${tool.name} → ${tool.method} ${tool.pathTemplate}`;
      });

    expect(offenders).toEqual([]);
  });

  test('no tool is generated for the OAuth protocol endpoints', () => {
    const names = naturaliEngineTools.map((tool) => {
      return tool.name;
    });

    for (const excluded of [
      'get-oauth-authorization-server-metadata',
      'get-oauth-protected-resource-metadata',
      'register-oauth-client',
      'authorize-oauth-client',
      'create-oauth-token',
    ]) {
      expect(names).not.toContain(excluded);
    }
  });
});

/**
 * A parameter a spec declares by `$ref` into a sibling file — the shape shared
 * components take, so a filter's grammar is written once — must still reach the
 * tool. A reference that resolves to nothing is dropped from the tool's inputs
 * silently, which serves the filter over REST and hides it from every agent.
 */
describe('shared parameters reach the tools that reference them', () => {
  const SPEC_DIR = path.resolve(__dirname, '../../../../src/rest/openapi/v1');

  type Referenced = { operationId: string; parameter: string };

  type SharedSpec = {
    components?: {
      parameters?: Record<string, { name?: string; in?: string }>;
    };
  };

  type PathsSpec = {
    paths?: Record<
      string,
      Record<string, { operationId?: string; parameters?: { $ref?: string }[] }>
    >;
  };

  const readSpec = <T>(file: string): T => {
    return load(fs.readFileSync(path.join(SPEC_DIR, file), 'utf-8')) as T;
  };

  /**
   * The name a `$ref` resolves to, for a query parameter. A header is never a
   * tool input — a `builtin` tool call carries a write precondition in the body —
   * so only the query half is measured here.
   */
  const queryParameterName = (ref: string): string | null => {
    const [file, pointer] = ref.split('#');
    if (!file || !pointer?.startsWith('/components/parameters/')) return null;
    const shared = readSpec<SharedSpec>(file);
    const parameter =
      shared.components?.parameters?.[
        pointer.replace('/components/parameters/', '')
      ];
    return parameter?.in === 'query' ? (parameter.name ?? null) : null;
  };

  const referencedIn = (spec: PathsSpec): Referenced[] => {
    const referenced: Referenced[] = [];
    for (const pathItem of Object.values(spec.paths ?? {})) {
      for (const operation of Object.values(pathItem)) {
        const operationId = operation.operationId;
        if (!operationId) continue;
        for (const parameter of operation.parameters ?? []) {
          const name =
            typeof parameter.$ref === 'string'
              ? queryParameterName(parameter.$ref)
              : null;
          if (name) referenced.push({ operationId, parameter: name });
        }
      }
    }
    return referenced;
  };

  const referencedQueryParameters = (): Referenced[] => {
    return fs
      .readdirSync(SPEC_DIR)
      .filter((file) => {
        return file.endsWith('.yaml');
      })
      .flatMap((file) => {
        return referencedIn(readSpec<PathsSpec>(file));
      });
  };

  test('every referenced query parameter is an input on its tool', () => {
    const referenced = referencedQueryParameters();
    // The shared files exist to be referenced; a run finding none has stopped
    // measuring anything.
    expect(referenced.length).toBeGreaterThan(0);

    const missing = referenced.filter(({ operationId, parameter }) => {
      const tool = naturaliEngineTools.find((candidate) => {
        return candidate.name === operationIdToToolName(operationId);
      });
      return (
        tool !== undefined &&
        !(parameter in (tool.inputSchema?.properties ?? {}))
      );
    });

    expect(missing).toEqual([]);
  });
});

/**
 * A field the API takes from an unrestricted credential only is refused to
 * every other caller, whatever its value. An agent's tools run as a project's
 * credential, so offering the field turns a call that would work into a
 * refusal whenever the model fills it.
 */
describe('no tool offers a field only an unrestricted credential may send', () => {
  /** How the specs say so: "Unrestricted credential only", "by an admin only". */
  const OPERATOR_ONLY =
    /unrestricted (credential|admin)|\badmin only\b|\bonly the admin\b/i;

  /**
   * Offered all the same: an administrator on MCP has no other tool that sets
   * them, and a marker hides a field from agents and from MCP alike.
   */
  const OFFERED = [
    'create-organization.control_policy_ids',
    'update-organization.control_policy_ids',
    'create-policy.published',
    'update-policy.published',
    'update-project.min_trigger_interval_seconds',
  ];

  /** Nested in a policy's statements, which only the full schemas spell out. */
  const OFFERED_IN_FULL = [
    'create-iam-token.denial',
    'create-policy.denial',
    'update-policy.denial',
  ];

  const operatorOnlyFields = (schema: unknown, at: string): string[] => {
    if (typeof schema !== 'object' || schema === null) return [];
    const { properties } = schema as { properties?: Record<string, unknown> };
    const own = Object.entries(properties ?? {}).flatMap(([name, property]) => {
      const { description } = property as { description?: unknown };
      return typeof description === 'string' && OPERATOR_ONLY.test(description)
        ? [`${at}.${name}`]
        : [];
    });
    return [
      ...own,
      ...Object.values(schema).flatMap((value) => {
        return operatorOnlyFields(value, at);
      }),
    ];
  };

  test.each([
    ['agent', naturaliEngineTools, OFFERED],
    ['MCP', naturaliEngineMcpTools, [...OFFERED, ...OFFERED_IN_FULL]],
  ])('in the %s tools, but the ones named here', (_, tools, expected) => {
    const offered = tools.flatMap((tool) => {
      return operatorOnlyFields(tool.inputSchema, tool.name);
    });
    expect([...new Set(offered)].sort()).toEqual([...expected].sort());
  });
});
