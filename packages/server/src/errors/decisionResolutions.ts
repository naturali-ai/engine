/** Resolutions of the decision and decider codes; merged into `ERROR_RESOLUTIONS`. */
export const DECISION_RESOLUTIONS: Record<string, string> = {
  DECIDER_AGENT_NOT_TOOL_LESS:
    "Point the decider at an agent with no `tool_bindings` and no `knowledge_config.write_memory_store_id`, or remove them from this one with `{{PATCH /agents/{agent_id}}}`. The agent's `instructions` and knowledge retrieval remain the place for domain context.",
  DECIDER_TOOL_NOT_CALLABLE:
    'Point the decider at an `http`, `pipeline` or `builtin` tool with no `input` or `questions` in its `preset_parameters`; a `builtin` tool names its `action` there. Reach an `mcp` tool through a `pipeline` step, which names its own `action`.',
  DECISION_ANSWER_INVALID:
    "Make the tool answer `{ answers: [{ name, probability | choice | score, probabilities?, confidence? }] }`, one per question, as OpenAI's Decisions API does; map an engine's own fields with the tool's `output_mapping` or a `pipeline` tool's `output`. Then request a new decision.",
  DECISION_NOT_PENDING:
    'Read the decision with {{GET /decisions/{decision_id}}}: a `queued` or `running` one is still with its agent or tool, and a settled one carries its `answers` or `error`, and a `cancelled` one was replaced: a playbook node whose inputs changed names its new decision in `decision_id`. Only a `pending` decision takes an answer.',
  DECISION_PRODUCER_OWNED:
    "Settle the work named in the decision's `source` instead, or answer the decision with {{POST /decisions/{decision_id}/answer}}.",
  DECISION_EXPIRED:
    'Request a new decision; pass a longer `expires_in`, or a longer `escalation.expires_in` on the decider, to give a person more time.',
  DECIDER_WAITS_ON_PERSON:
    'Point the scorer or node at a decider answered by an agent or a tool, without `escalation` for a playbook node, or change the decider with {{PATCH /deciders/{decider_id}}}.',
  DECIDER_HAS_DEPENDENTS:
    'Clear `decider_id` on the guardrails in `meta.guardrail_ids` with `{{PATCH /guardrails/{guardrail_id}}}`, or delete them, then delete the decider.',
};
