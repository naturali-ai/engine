import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { load as parseYaml } from 'js-yaml';
import { getMergedOpenApiSpec } from 'src/lib/openapiSpec';

/**
 * An agent's `tool_choice` is described once, by the `AgentToolChoice`
 * component, and every agent schema reads it, so the operations that write or
 * return an agent cannot answer different descriptions of one field.
 */

const AGENTS_SPEC = join(
  __dirname,
  '../../../../src/rest/openapi/v1/agents.yaml'
);

const SHARED_REF = '#/components/schemas/AgentToolChoice';

// A step rule's `tool_choice` overrides one step and also accepts `null`: its
// own field, described by its own schema.
const OWN_TOOL_CHOICE = new Set(['AgentStepRule']);

type Schema = Record<string, unknown>;

const isRecord = (value: unknown): value is Schema => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const agentSchemas = (): Record<string, Schema> => {
  const spec = parseYaml(readFileSync(AGENTS_SPEC, 'utf-8'));
  if (!isRecord(spec) || !isRecord(spec.components)) return {};
  const { schemas } = spec.components;
  return isRecord(schemas) ? (schemas as Record<string, Schema>) : {};
};

const toolChoiceOf = (schema: Schema): unknown => {
  return isRecord(schema.properties)
    ? schema.properties.tool_choice
    : undefined;
};

const resolve = (schema: unknown): Schema | undefined => {
  if (!isRecord(schema)) return undefined;
  if (typeof schema.$ref !== 'string') return schema;
  const name = schema.$ref.split('/').pop() ?? '';
  const target = getMergedOpenApiSpec().components.schemas[name];
  return isRecord(target) ? target : undefined;
};

/** The descriptions of every agent `tool_choice` reachable from `schema`. */
const collectDescriptions = (args: {
  schema: unknown;
  seen: Set<unknown>;
  found: Set<string>;
}): void => {
  const named =
    isRecord(args.schema) && typeof args.schema.$ref === 'string'
      ? args.schema.$ref.split('/').pop()
      : undefined;
  if (named && OWN_TOOL_CHOICE.has(named)) return;
  const schema = resolve(args.schema);
  if (!schema || args.seen.has(schema)) return;
  args.seen.add(schema);
  const toolChoice = resolve(toolChoiceOf(schema));
  if (toolChoice) args.found.add(String(toolChoice.description));
  const children = [
    ...(isRecord(schema.properties) ? Object.values(schema.properties) : []),
    schema.items,
    ...(Array.isArray(schema.allOf) ? schema.allOf : []),
  ];
  for (const child of children) {
    collectDescriptions({ ...args, schema: child });
  }
};

const operationSchemas = (operation: Schema): unknown[] => {
  const bodies = [
    operation.requestBody,
    ...(isRecord(operation.responses)
      ? Object.values(operation.responses)
      : []),
  ];
  return bodies.flatMap((body) => {
    if (!isRecord(body) || !isRecord(body.content)) return [];
    const json = body.content['application/json'];
    return isRecord(json) ? [json.schema] : [];
  });
};

/** operationId → the agent `tool_choice` descriptions it answers. */
const descriptionsByOperation = (): Map<string, Set<string>> => {
  const result = new Map<string, Set<string>>();
  for (const methods of Object.values(getMergedOpenApiSpec().paths)) {
    if (!isRecord(methods)) continue;
    for (const operation of Object.values(methods)) {
      if (!isRecord(operation) || typeof operation.operationId !== 'string') {
        continue;
      }
      const found = new Set<string>();
      for (const schema of operationSchemas(operation)) {
        collectDescriptions({ schema, seen: new Set(), found });
      }
      if (found.size > 0) result.set(operation.operationId, found);
    }
  }
  return result;
};

test('the shared component describes tool_choice', () => {
  const shared = agentSchemas().AgentToolChoice;
  expect(typeof shared?.description).toBe('string');
});

test('every agent schema reads tool_choice from the shared component', () => {
  const declaring = Object.entries(agentSchemas()).filter(([name, schema]) => {
    return !OWN_TOOL_CHOICE.has(name) && toolChoiceOf(schema) !== undefined;
  });

  expect(
    declaring.map(([name]) => {
      return name;
    })
  ).toEqual(
    expect.arrayContaining([
      'Agent',
      'CreateAgentRequest',
      'UpdateAgentRequest',
    ])
  );
  for (const [name, schema] of declaring) {
    expect({ name, tool_choice: toolChoiceOf(schema) }).toEqual({
      name,
      tool_choice: { $ref: SHARED_REF },
    });
  }
});

test('every operation answers the one tool_choice description', () => {
  const byOperation = descriptionsByOperation();
  const shared = resolve({ $ref: SHARED_REF })?.description;

  expect([...byOperation.keys()]).toEqual(
    expect.arrayContaining([
      'createAgent',
      'getAgent',
      'listAgents',
      'updateAgent',
      'patchAgent',
    ])
  );
  for (const [operationId, descriptions] of byOperation) {
    expect({ operationId, descriptions: [...descriptions] }).toEqual({
      operationId,
      descriptions: [shared],
    });
  }
});
