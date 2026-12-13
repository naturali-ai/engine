import type { AttachedGuardrail } from '../../../../src/lib/guardrailEvaluation';
import {
  composeGuardrailOutcome,
  evaluateGuardrail,
  strictestOutcome,
} from '../../../../src/lib/guardrailEvaluation';

const attach = (
  document: AttachedGuardrail['document'],
  overrides: Partial<AttachedGuardrail> = {}
): AttachedGuardrail => {
  return {
    guardrailId: 'guard_test',
    version: 1,
    scope: 'tool',
    document,
    ...overrides,
  };
};

describe('guardrailEvaluation', () => {
  describe('evaluateGuardrail — literal classes', () => {
    test('execute always executes', () => {
      const result = evaluateGuardrail({
        guardrail: attach({ class: 'execute' }),
        context: {},
      });
      expect(result.class).toBe('execute');
      expect(result.outcome).toBe('execute');
      expect(result.guardResult).toBeNull();
    });

    test('require_decision requires a decision', () => {
      const result = evaluateGuardrail({
        guardrail: attach({ class: 'require_decision' }),
        context: {},
      });
      expect(result.class).toBe('require_decision');
      expect(result.outcome).toBe('require_decision');
      expect(result.guardResult).toBeNull();
    });

    test('block is blocked', () => {
      const result = evaluateGuardrail({
        guardrail: attach({ class: 'block' }),
        context: {},
      });
      expect(result.class).toBe('block');
      expect(result.outcome).toBe('block');
      expect(result.guardResult).toBeNull();
    });
  });

  describe('evaluateGuardrail — the guard class', () => {
    test('a passing guard executes', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: { '<': [{ var: 'args.amount' }, 500] },
        }),
        context: { args: { amount: 100 } },
      });
      expect(result.class).toBe('guard');
      expect(result.outcome).toBe('execute');
      expect(result.guardResult).toBe(true);
    });

    test('a failing guard trips', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: { '<': [{ var: 'args.amount' }, 500] },
        }),
        context: { args: { amount: 900 } },
      });
      expect(result.class).toBe('guard');
      expect(result.outcome).toBe('trip');
      expect(result.guardResult).toBe(false);
    });

    test('a class conditional on the guard requires a decision when it fails', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: {
            if: [
              { '<': [{ var: 'args.amount' }, 500] },
              'execute',
              'require_decision',
            ],
          },
          default_class: 'require_decision',
        }),
        context: { args: { amount: 900 } },
      });
      expect(result.outcome).toBe('require_decision');
      expect(result.guardResult).toBeNull();
    });

    test('a guard class with no guard fails closed (trip)', () => {
      const result = evaluateGuardrail({
        guardrail: attach({ class: 'guard' }),
        context: {},
      });
      expect(result.class).toBe('guard');
      expect(result.outcome).toBe('trip');
      expect(result.guardResult).toBe(false);
    });

    test('a guard referencing a missing context key fails closed', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: {
            '<=': [{ var: 'args.amount' }, { var: 'context.max_daily_budget' }],
          },
        }),
        // context.max_daily_budget absent → var resolves null → guard false
        context: { args: { amount: 100 } },
      });
      expect(result.outcome).toBe('trip');
      expect(result.guardResult).toBe(false);
    });

    test('a guard reads runtime.* from the runtime namespace', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: { '<': [{ var: 'runtime.projects.cost_usd.24h' }, 1000] },
        }),
        context: { runtime: { projects: { cost_usd: { '24h': 812.4 } } } },
      });
      expect(result.outcome).toBe('execute');
      expect(result.guardResult).toBe(true);
    });

    // json-logic-engine coerces a `null` var to 0 for numeric comparisons, so
    // `{ var: 'runtime.projects.tool_calls.24h' }` on the *left* of `<` would
    // otherwise evaluate `null < 100` as `true` and pass the guard — the
    // opposite of the documented fail-closed invariant.
    test('a guard referencing an unresolvable runtime.* var fails closed for <', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: { '<': [{ var: 'runtime.projects.tool_calls.24h' }, 100] },
        }),
        // An empty `runtime` bag stands in for any provider that could not resolve
        // the key — the evaluator's invariant is independent of which one.
        context: { runtime: {} },
      });
      expect(result.outcome).toBe('trip');
      expect(result.guardResult).toBe(false);
    });

    test('a guard referencing an unresolvable runtime.* var fails closed for <=', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: { '<=': [{ var: 'runtime.projects.tool_calls.24h' }, 100] },
        }),
        context: { runtime: {} },
      });
      expect(result.outcome).toBe('trip');
      expect(result.guardResult).toBe(false);
    });

    test('a guard referencing an unresolvable context.* var on the left of < fails closed', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: { '<': [{ var: 'context.actions_today' }, 100] },
        }),
        context: {},
      });
      expect(result.outcome).toBe('trip');
      expect(result.guardResult).toBe(false);
    });

    test('a guard still passes when the referenced runtime.* var actually resolves', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: { '<': [{ var: 'runtime.projects.tool_calls.24h' }, 100] },
        }),
        context: { runtime: { projects: { tool_calls: { '24h': 5 } } } },
      });
      expect(result.outcome).toBe('execute');
      expect(result.guardResult).toBe(true);
    });

    test('an iterator element var resolves against the element', () => {
      const guardrail = attach({
        class: {
          if: [
            {
              some: [
                { var: 'args.messages' },
                { '!!': { var: 'content.type' } },
              ],
            },
            'block',
            'execute',
          ],
        },
      });
      const refused = evaluateGuardrail({
        guardrail,
        context: {
          args: { messages: [{ content: 'hi' }, { content: { type: 'img' } }] },
        },
      });
      const allowed = evaluateGuardrail({
        guardrail,
        context: { args: { messages: [{ content: 'hi' }] } },
      });
      expect(refused.outcome).toBe('block');
      expect(allowed.outcome).toBe('execute');
    });

    test('an unresolvable runtime.* var reached through ../.. fails closed', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: {
            all: [
              { var: 'args.items' },
              {
                '<': [{ var: '../../runtime.projects.tool_calls.24h' }, 100],
              },
            ],
          },
        }),
        context: { args: { items: [1] }, runtime: {} },
      });
      expect(result.outcome).toBe('trip');
      expect(result.guardResult).toBe(false);
    });

    test('an element field named context is not a root context.* var', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: {
            all: [
              { var: 'args.items' },
              { '<': [{ var: 'context.size' }, 100] },
            ],
          },
        }),
        context: { args: { items: [{ context: { size: 5 } }] } },
      });
      expect(result.outcome).toBe('execute');
      expect(result.guardResult).toBe(true);
    });

    // The evaluator matches `var` paths against the caller's context verbatim —
    // the casing is preserved end-to-end (caseTransform leaves guardrail_context
    // as a pass-through bag), so a snake_case document reads a snake_case key.
    test('a snake_case context var path resolves against a verbatim snake_case key', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          class: 'guard',
          guard: {
            '<=': [{ var: 'args.amount' }, { var: 'context.max_daily_budget' }],
          },
        }),
        context: { args: { amount: 100 }, context: { max_daily_budget: 500 } },
      });
      expect(result.outcome).toBe('execute');
      expect(result.guardResult).toBe(true);
    });
  });

  describe('evaluateGuardrail — class expressions and fail-closed default', () => {
    test('a class expression resolves the class from args', () => {
      const document = {
        default_class: 'require_decision' as const,
        class: {
          if: [
            { '<': [{ var: 'args.amount' }, 500] },
            'guard',
            'require_decision',
          ],
        },
        guard: { '<': [{ var: 'args.amount' }, 500] },
      };
      const below = evaluateGuardrail({
        guardrail: attach(document),
        context: { args: { amount: 100 } },
      });
      expect(below.class).toBe('guard');
      expect(below.outcome).toBe('execute');

      const atOrAbove = evaluateGuardrail({
        guardrail: attach(document),
        context: { args: { amount: 500 } },
      });
      expect(atOrAbove.class).toBe('require_decision');
      expect(atOrAbove.outcome).toBe('require_decision');
    });

    test('an invalid class result resolves to default_class', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          default_class: 'block',
          // var missing → null → not a valid class → default_class
          class: { var: 'args.nope' },
        }),
        context: {},
      });
      expect(result.class).toBe('block');
      expect(result.outcome).toBe('block');
    });

    test('an invalid class result with no default_class falls to C (fail-closed)', () => {
      const result = evaluateGuardrail({
        guardrail: attach({ class: { var: 'args.nope' } }),
        context: {},
      });
      expect(result.class).toBe('require_decision');
      expect(result.outcome).toBe('require_decision');
    });

    // Same null → 0 coercion bug as the guard case, but here it would let a `<`
    // comparison over an unresolvable runtime.* var pick the "execute" branch of an
    // `if`, which is itself a valid class — so the existing "invalid result"
    // check alone can't catch it.
    test('a class expression using an unresolvable runtime.* var falls back to default_class', () => {
      const result = evaluateGuardrail({
        guardrail: attach({
          default_class: 'require_decision',
          class: {
            if: [
              { '<': [{ var: 'runtime.projects.tool_calls.24h' }, 100] },
              'execute',
              'require_decision',
            ],
          },
        }),
        context: { runtime: {} },
      });
      expect(result.class).toBe('require_decision');
      expect(result.outcome).toBe('require_decision');
    });
  });

  describe('strictestOutcome ordering', () => {
    test('trip > block > require_decision > execute', () => {
      expect(strictestOutcome('execute', 'require_decision')).toBe(
        'require_decision'
      );
      expect(strictestOutcome('require_decision', 'block')).toBe('block');
      expect(strictestOutcome('block', 'trip')).toBe('trip');
      expect(strictestOutcome('trip', 'execute')).toBe('trip');
      expect(strictestOutcome('block', 'execute')).toBe('block');
      expect(strictestOutcome('execute', 'execute')).toBe('execute');
    });
  });

  describe('composeGuardrailOutcome — stricter-wins', () => {
    test('no guardrails means execute', () => {
      const composed = composeGuardrailOutcome({
        guardrails: [],
        context: {},
      });
      expect(composed.outcome).toBe('execute');
      expect(composed.evaluations).toHaveLength(0);
    });

    test('execute defers to require_decision (stricter wins)', () => {
      const composed = composeGuardrailOutcome({
        guardrails: [
          attach(
            { class: 'execute' },
            { scope: 'agent', guardrailId: 'guard_a' }
          ),
          attach(
            { class: 'require_decision' },
            { scope: 'tool', guardrailId: 'guard_c' }
          ),
        ],
        context: {},
      });
      expect(composed.outcome).toBe('require_decision');
      expect(composed.evaluations).toHaveLength(2);
    });

    test('a failing guard wins over a passing one (guards-AND)', () => {
      const composed = composeGuardrailOutcome({
        guardrails: [
          attach(
            { class: 'guard', guard: { '<': [{ var: 'args.amount' }, 500] } },
            { guardrailId: 'guard_pass' }
          ),
          attach(
            { class: 'guard', guard: { '<': [{ var: 'args.amount' }, 50] } },
            { guardrailId: 'guard_fail' }
          ),
        ],
        context: { args: { amount: 100 } },
      });
      expect(composed.outcome).toBe('trip');
    });

    test('a block wins over a require_decision', () => {
      const composed = composeGuardrailOutcome({
        guardrails: [
          attach(
            { class: 'require_decision' },
            { scope: 'project', guardrailId: 'guard_c' }
          ),
          attach({ class: 'block' }, { scope: 'tool', guardrailId: 'guard_d' }),
        ],
        context: {},
      });
      expect(composed.outcome).toBe('block');
    });

    test('a trip outranks a block across guardrails', () => {
      const composed = composeGuardrailOutcome({
        guardrails: [
          attach({ class: 'block' }, { guardrailId: 'guard_block' }),
          attach(
            { class: 'guard', guard: { '<': [{ var: 'args.amount' }, 50] } },
            { guardrailId: 'guard_hard' }
          ),
        ],
        context: { args: { amount: 100 } },
      });
      expect(composed.outcome).toBe('trip');
    });
  });
});
