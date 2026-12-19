import type {
  OrchestrationEdge,
  OrchestrationNode,
} from 'src/lib/orchestrations';
import {
  collectVarRefs,
  validateOrchestrationGraph,
} from 'src/lib/orchestrationValidation';

const validate = (args: {
  nodes: OrchestrationNode[];
  edges: OrchestrationEdge[];
  inputSchema?: object | null;
}) => {
  return validateOrchestrationGraph(args);
};

describe('collectVarRefs', () => {
  test('extracts a simple var reference', () => {
    expect(collectVarRefs({ var: 'foo' })).toEqual(['foo']);
  });

  test('extracts var with default array form', () => {
    expect(collectVarRefs({ var: ['foo', 'fallback'] })).toEqual(['foo']);
  });

  test('extracts nested var references inside operators', () => {
    expect(
      collectVarRefs({ '+': [{ var: 'a' }, { cat: [{ var: 'b' }, 'x'] }] })
    ).toEqual(['a', 'b']);
  });

  test('ignores the empty (whole-state) path and numeric indices', () => {
    expect(collectVarRefs({ var: '' })).toEqual([]);
    expect(collectVarRefs({ var: 0 })).toEqual([]);
  });

  test('leaves out vars that read an iterator element', () => {
    expect(
      collectVarRefs({
        map: [{ var: 'items' }, { cat: [{ var: 'name' }, { var: '../../x' }] }],
      })
    ).toEqual(['items', 'x']);
  });

  test('returns nothing for literals', () => {
    expect(collectVarRefs('hello')).toEqual([]);
    expect(collectVarRefs(42)).toEqual([]);
  });
});

describe('validateOrchestrationGraph', () => {
  describe('node shape', () => {
    test('flags a node missing its required field', () => {
      const result = validate({
        nodes: [{ id: 'a', type: 'agent' }],
        edges: [],
      });
      expect(result.valid).toBe(false);
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining("missing required field 'agent_id'"),
        })
      );
    });

    test('accepts a node that has its required field', () => {
      const result = validate({
        nodes: [{ id: 'a', type: 'agent', agentId: 'agt_1' }],
        edges: [],
      });
      expect(result.valid).toBe(true);
    });

    test('rejects a tool node that has action instead of operationId', () => {
      const rawNode = {
        id: 'n1',
        type: 'tool',
        toolId: 'tool_abc',
        action: 'listAgents',
      } as unknown as OrchestrationNode;
      const result = validate({ nodes: [rawNode], edges: [] });
      expect(result.valid).toBe(false);
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining('operationId'),
        })
      );
    });

    test('accepts a tool node with operationId and no action', () => {
      const result = validate({
        nodes: [
          {
            id: 'n1',
            type: 'tool',
            toolId: 'tool_abc',
            operationId: 'listAgents',
          },
        ],
        edges: [],
      });
      expect(result.valid).toBe(true);
    });

    test('flags a poll node missing toolId, exitCondition and interval', () => {
      const result = validate({
        nodes: [{ id: 'p', type: 'poll' }],
        edges: [],
      });
      expect(result.valid).toBe(false);
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining("missing required field 'tool_id'"),
        })
      );
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          path: 'nodes[0].exit_condition',
          message: expect.stringContaining('stop condition'),
        })
      );
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          path: 'nodes[0].interval',
          message: expect.stringContaining("'interval'"),
        })
      );
    });

    test('accepts a fully specified poll node', () => {
      const result = validate({
        nodes: [
          {
            id: 'p',
            type: 'poll',
            toolId: 'tool_abc',
            interval: '5s',
            exitCondition: { '==': [{ var: 'response.status' }, 'completed'] },
          },
        ],
        edges: [],
      });
      expect(result.valid).toBe(true);
    });

    test('flags duplicate node ids', () => {
      const result = validate({
        nodes: [
          { id: 'dup', type: 'transform', expression: 1 },
          { id: 'dup', type: 'transform', expression: 2 },
        ],
        edges: [],
      });
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining("Duplicate node id 'dup'"),
        })
      );
    });
  });

  describe('edges', () => {
    test.each([
      { edge: { from: 'a', to: 'ghost' }, end: 'to' },
      { edge: { from: 'ghost', to: 'a' }, end: 'from' },
    ])('flags an edge whose $end names an unknown node', ({ edge, end }) => {
      const result = validate({
        nodes: [{ id: 'a', type: 'transform', expression: 1 }],
        edges: [edge],
      });
      expect(result.valid).toBe(false);
      expect(result.problems).toEqual([
        {
          code: 'UNKNOWN_NODE',
          path: `edges[0].${end}`,
          message: "Edge references unknown node 'ghost'.",
        },
      ]);
    });

    test('flags an edge condition naming an unknown error code', () => {
      const result = validate({
        nodes: [
          { id: 'a', type: 'transform', expression: 1 },
          { id: 'b', type: 'transform', expression: 2 },
        ],
        edges: [
          { from: 'a', to: 'b', condition: 'error:INTERNAL_ERROR' },
          { from: 'a', to: 'b', condition: 'error:NOT_A_CODE' },
        ],
      });
      expect(result.problems).toEqual([
        {
          code: 'UNKNOWN_ERROR_CODE',
          path: 'edges[1].condition',
          message: "Edge condition names unknown error code 'NOT_A_CODE'.",
        },
      ]);
    });

    test('flags a cycle when no loop node is present', () => {
      const result = validate({
        nodes: [
          { id: 'a', type: 'transform', expression: 1 },
          { id: 'b', type: 'transform', expression: 2 },
        ],
        edges: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'a' },
        ],
      });
      expect(result.problems).toContainEqual({
        code: 'CYCLE',
        path: 'edges',
        message: 'Cycle detected in orchestration graph: a, b.',
      });
    });

    test('names each cycle apart, a self-loop included', () => {
      const result = validate({
        nodes: [
          { id: 'a', type: 'transform', expression: 1 },
          { id: 'b', type: 'transform', expression: 2 },
          { id: 'c', type: 'transform', expression: 3 },
        ],
        edges: [
          { from: 'a', to: 'a' },
          { from: 'b', to: 'c' },
          { from: 'c', to: 'b' },
        ],
      });
      expect(result.problems).toContainEqual({
        code: 'CYCLE',
        path: 'edges',
        message: 'Cycle detected in orchestration graph: a; b, c.',
      });
    });

    test('allows a cycle when a loop node is present', () => {
      const result = validate({
        nodes: [
          { id: 'a', type: 'loop', orchestrationId: 'orch_child' },
          { id: 'b', type: 'transform', expression: 2 },
        ],
        edges: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'a' },
        ],
      });
      expect(
        result.problems.some((e) => {
          return e.message.includes('Cycle');
        })
      ).toBe(false);
    });
  });

  describe('inputMapping reachability', () => {
    test('errors when a referenced state key is never written upstream (closed input contract)', () => {
      const result = validate({
        nodes: [
          { id: 'a', type: 'transform', expression: 1 },
          {
            id: 'b',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'missing' } },
          },
        ],
        edges: [{ from: 'a', to: 'b' }],
        inputSchema: {
          type: 'object',
          properties: { other: { type: 'string' } },
        },
      });
      expect(result.valid).toBe(false);
      expect(result.problems).toEqual([
        {
          code: 'UNWRITTEN_STATE_KEY',
          path: 'nodes[1].input_mapping.val',
          message:
            "references state.missing but no upstream node writes 'state.missing'; it is not declared in input_schema either.",
        },
      ]);
    });

    test('does not error on an unwritten ref when no input_schema is declared (open contract)', () => {
      const result = validate({
        nodes: [
          {
            id: 'b',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'fromRunInput' } },
          },
        ],
        edges: [],
      });
      expect(result.valid).toBe(true);
    });

    test('accepts a reference written by an upstream node', () => {
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            stateMapping: { 'state.step1': { var: 'output.result' } },
          },
          {
            id: 'b',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'step1' } },
          },
        ],
        edges: [{ from: 'a', to: 'b' }],
      });
      expect(result.valid).toBe(true);
      expect(result.warnings).toHaveLength(0);
    });

    test('accepts a reference written by an upstream node whose stateMapping key omits the state. prefix', () => {
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            stateMapping: { step1: { var: 'output.result' } },
          },
          {
            id: 'b',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'step1' } },
          },
        ],
        edges: [{ from: 'a', to: 'b' }],
        inputSchema: {
          type: 'object',
          properties: { other: { type: 'string' } },
        },
      });
      expect(result.valid).toBe(true);
      expect(result.warnings).toHaveLength(0);
    });

    test('accepts a namespaced reference satisfied by the run input schema', () => {
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'input.seed' } },
          },
        ],
        edges: [],
        inputSchema: {
          type: 'object',
          properties: { seed: { type: 'string' } },
        },
      });
      expect(result.valid).toBe(true);
    });

    test('rejects a flat (non-namespaced) reference even when input_schema declares the key', () => {
      // Run input is seeded only under the `input` namespace (not flat), so a
      // flat {"var": "seed"} is never satisfiable at runtime regardless of
      // input_schema — static validation must not report it as reachable.
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'seed' } },
          },
        ],
        edges: [],
        inputSchema: {
          type: 'object',
          properties: { seed: { type: 'string' } },
        },
      });
      expect(result.valid).toBe(false);
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          path: 'nodes[0].input_mapping.val',
          // The message must steer the author to the actual fix (the input
          // namespace), not falsely claim the key is undeclared.
          message: expect.stringContaining('{"var": "input.seed"}'),
        })
      );
    });

    test('accepts a namespaced reference satisfied by an input schema with no `properties` key', () => {
      // Falls back to scanning the schema's own top-level keys (excluding
      // JSON-schema keywords) when `properties` is absent.
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'input.seed' } },
          },
        ],
        edges: [],
        inputSchema: {
          type: 'object',
          seed: { type: 'string' },
        },
      });
      expect(result.valid).toBe(true);
    });

    test('closes the input contract on the own keys of a schema with no `properties` key', () => {
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'fromRunInput' } },
          },
        ],
        edges: [],
        inputSchema: { type: 'object', seed: { type: 'string' } },
      });
      expect(result.problems).toEqual([
        expect.objectContaining({
          code: 'UNWRITTEN_STATE_KEY',
          path: 'nodes[0].input_mapping.val',
        }),
      ]);
    });

    test('keeps the input contract open when the schema has only keywords', () => {
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'fromRunInput' } },
          },
        ],
        edges: [],
        inputSchema: {
          type: 'object',
          required: [],
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          additionalProperties: true,
          title: 'Run input',
          description: 'Anything.',
        },
      });
      expect(result.valid).toBe(true);
    });

    test('accepts a namespaced `input.<name>` reference against the input schema', () => {
      // Run input is seeded under `input.`, so a reference through it must
      // validate even with a closed input_schema, never be rejected as "no
      // upstream node writes 'state.input'".
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            inputMapping: { prompt: { var: 'input.cycle_task' } },
          },
        ],
        edges: [],
        inputSchema: {
          type: 'object',
          properties: { cycle_task: { type: 'string' } },
        },
      });
      expect(result.valid).toBe(true);
    });

    test('errors when the writer is a parallel (non-upstream) node', () => {
      const result = validate({
        nodes: [
          {
            id: 'writer',
            type: 'transform',
            expression: 1,
            stateMapping: { 'state.shared': { var: 'output.result' } },
          },
          {
            id: 'reader',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'shared' } },
          },
        ],
        edges: [],
        inputSchema: {
          type: 'object',
          properties: { other: { type: 'string' } },
        },
      });
      expect(result.valid).toBe(false);
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          path: 'nodes[1].input_mapping.val',
        })
      );
    });

    test('warns when a key is only written on a conditional branch', () => {
      const result = validate({
        nodes: [
          { id: 'cond', type: 'condition', expression: 'yes' },
          {
            id: 'yes_node',
            type: 'transform',
            expression: 1,
            stateMapping: { 'state.branch': { var: 'output.result' } },
          },
          {
            id: 'no_node',
            type: 'transform',
            expression: 2,
          },
          {
            id: 'join',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'branch' } },
          },
        ],
        edges: [
          { from: 'cond', to: 'yes_node', condition: 'yes' },
          { from: 'cond', to: 'no_node', condition: 'no' },
          { from: 'yes_node', to: 'join' },
          { from: 'no_node', to: 'join' },
        ],
      });
      expect(result.valid).toBe(true);
      expect(result.warnings).toEqual([
        {
          code: 'CONDITIONAL_STATE_KEY',
          path: 'nodes[3].input_mapping.val',
          message:
            'state.branch is only written on a conditional branch and may be undefined when this node runs.',
        },
      ]);
    });

    test('a writer that dominates the reader guarantees the key, beside a conditional writer', () => {
      const result = validate({
        nodes: [
          {
            id: 'cond',
            type: 'condition',
            expression: 'yes',
            stateMapping: { 'state.branch': { var: 'output.result' } },
          },
          {
            id: 'yes_node',
            type: 'transform',
            expression: 1,
            stateMapping: { 'state.branch': { var: 'output.result' } },
          },
          { id: 'no_node', type: 'transform', expression: 2 },
          {
            id: 'join',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'branch' } },
          },
        ],
        edges: [
          { from: 'cond', to: 'yes_node', condition: 'yes' },
          { from: 'cond', to: 'no_node', condition: 'no' },
          { from: 'yes_node', to: 'join' },
          { from: 'no_node', to: 'join' },
        ],
      });
      expect(result).toEqual({ valid: true, problems: [], warnings: [] });
    });

    test('does not produce a false error when both branches write the key', () => {
      const result = validate({
        nodes: [
          { id: 'cond', type: 'condition', expression: 'yes' },
          {
            id: 'yes_node',
            type: 'transform',
            expression: 1,
            stateMapping: { 'state.branch': { var: 'output.result' } },
          },
          {
            id: 'no_node',
            type: 'transform',
            expression: 2,
            stateMapping: { 'state.branch': { var: 'output.result' } },
          },
          {
            id: 'join',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'branch' } },
          },
        ],
        edges: [
          { from: 'cond', to: 'yes_node', condition: 'yes' },
          { from: 'cond', to: 'no_node', condition: 'no' },
          { from: 'yes_node', to: 'join' },
          { from: 'no_node', to: 'join' },
        ],
      });
      // Both branches write state.branch, but neither writer dominates the
      // join (they are mutually exclusive), so this remains a warning rather
      // than a guaranteed write. The important guarantee is: no false error.
      expect(result.valid).toBe(true);
    });

    test('keeps the input contract open when input_schema is null', () => {
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'fromRunInput' } },
          },
        ],
        edges: [],
        inputSchema: null,
      });
      expect(result).toEqual({ valid: true, problems: [], warnings: [] });
    });

    test('closes the input contract on a `properties` key that is not an object', () => {
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'fromRunInput' } },
          },
        ],
        edges: [],
        inputSchema: { properties: true },
      });
      expect(result.problems).toEqual([
        expect.objectContaining({
          code: 'UNWRITTEN_STATE_KEY',
          path: 'nodes[0].input_mapping.val',
        }),
      ]);
    });

    test('a bare `state.` stateMapping key writes no state key', () => {
      const result = validate({
        nodes: [
          {
            id: 'a',
            type: 'transform',
            expression: 1,
            stateMapping: { 'state.': { var: 'output' } },
          },
          {
            id: 'b',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: '.x' } },
          },
        ],
        edges: [{ from: 'a', to: 'b' }],
        inputSchema: {
          type: 'object',
          properties: { other: { type: 'string' } },
        },
      });
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          code: 'UNWRITTEN_STATE_KEY',
          path: 'nodes[1].input_mapping.val',
        })
      );
    });

    test('a node error outside the edges keeps reachability analysed', () => {
      const result = validate({
        nodes: [
          { id: 'a', type: 'agent' },
          {
            id: 'b',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'missing' } },
          },
        ],
        edges: [{ from: 'a', to: 'b' }],
        inputSchema: {
          type: 'object',
          properties: { other: { type: 'string' } },
        },
      });
      expect(result.problems).toContainEqual(
        expect.objectContaining({
          code: 'UNWRITTEN_STATE_KEY',
          path: 'nodes[1].input_mapping.val',
        })
      );
    });

    test('skips reachability analysis when an edge is dangling', () => {
      const result = validate({
        nodes: [
          {
            id: 'b',
            type: 'transform',
            expression: 1,
            inputMapping: { val: { var: 'missing' } },
          },
        ],
        edges: [{ from: 'ghost', to: 'b' }],
        inputSchema: {
          type: 'object',
          properties: { other: { type: 'string' } },
        },
      });
      // The dangling-edge error is reported; reachability is not analysed.
      expect(
        result.problems.some((e) => {
          return e.path === 'edges[0].from';
        })
      ).toBe(true);
      expect(
        result.problems.some((e) => {
          return e.path === 'nodes[0].input_mapping.val';
        })
      ).toBe(false);
    });
  });

  describe('node artifact references', () => {
    const CLOSED = {
      type: 'object',
      properties: { other: { type: 'string' } },
    };
    const reading = (ref: string): OrchestrationNode => {
      return {
        id: 'reader',
        type: 'transform',
        expression: 1,
        inputMapping: { val: { var: ref } },
      };
    };

    test('accepts a reference to an upstream node', () => {
      const result = validate({
        nodes: [
          { id: 'a', type: 'transform', expression: 1 },
          reading('nodes.a.output'),
        ],
        edges: [{ from: 'a', to: 'reader' }],
      });
      expect(result).toEqual({ valid: true, problems: [], warnings: [] });
    });

    test.each([
      { ref: 'nodes.a.output', what: 'a parallel node' },
      { ref: 'nodes.ghost.output', what: 'an unknown node' },
    ])('errors on a reference to $what', ({ ref }) => {
      const nodeId = ref.split('.')[1];
      for (const inputSchema of [undefined, CLOSED]) {
        const result = validate({
          nodes: [{ id: 'a', type: 'transform', expression: 1 }, reading(ref)],
          edges: [],
          inputSchema,
        });
        expect(result.problems).toEqual([
          {
            code: 'NODE_NOT_UPSTREAM',
            path: 'nodes[1].input_mapping.val',
            message: `references ${ref} but '${nodeId}' is not an earlier (upstream) node in this graph.`,
          },
        ]);
      }
    });

    test('accepts a bare `nodes` reference that names no node', () => {
      const result = validate({
        nodes: [
          { id: 'a', type: 'transform', expression: 1 },
          reading('nodes'),
        ],
        edges: [{ from: 'a', to: 'reader' }],
        inputSchema: CLOSED,
      });
      expect(result).toEqual({ valid: true, problems: [], warnings: [] });
    });

    test('warns on a reference to a node on a conditional branch', () => {
      const result = validate({
        nodes: [
          { id: 'cond', type: 'condition', expression: 'yes' },
          { id: 'yes_node', type: 'transform', expression: 1 },
          { id: 'no_node', type: 'transform', expression: 2 },
          reading('nodes.yes_node.output'),
        ],
        edges: [
          { from: 'cond', to: 'yes_node', condition: 'yes' },
          { from: 'cond', to: 'no_node', condition: 'no' },
          { from: 'yes_node', to: 'reader' },
          { from: 'no_node', to: 'reader' },
        ],
      });
      expect(result.problems).toEqual([]);
      expect(result.warnings).toEqual([
        {
          code: 'CONDITIONAL_STATE_KEY',
          path: 'nodes[3].input_mapping.val',
          message:
            'state.nodes is only written on a conditional branch and may be undefined when this node runs.',
        },
      ]);
    });
  });

  describe('loop item variable', () => {
    const CLOSED = {
      type: 'object',
      properties: { other: { type: 'string' } },
    };

    test.each([
      { itemVariable: undefined, ref: 'item.name' },
      { itemVariable: 'row', ref: 'row.name' },
    ])(
      'a loop node reads its item variable $ref under a closed input contract',
      ({ itemVariable, ref }) => {
        const result = validate({
          nodes: [
            {
              id: 'each',
              type: 'loop',
              orchestrationId: 'orch_child',
              itemVariable,
              inputMapping: { name: { var: ref } },
            },
          ],
          edges: [],
          inputSchema: CLOSED,
        });
        expect(result).toEqual({ valid: true, problems: [], warnings: [] });
      }
    );

    test('a node other than a loop has no item variable', () => {
      const result = validate({
        nodes: [
          {
            id: 'step',
            type: 'transform',
            expression: 1,
            itemVariable: 'item',
            inputMapping: { name: { var: 'item.name' } },
          },
        ],
        edges: [],
        inputSchema: CLOSED,
      });
      expect(result.problems).toEqual([
        expect.objectContaining({
          code: 'UNWRITTEN_STATE_KEY',
          path: 'nodes[0].input_mapping.name',
        }),
      ]);
    });
  });
});
