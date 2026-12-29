/** What to do about a refusal of a task, a link or a dependency. */
export const TASK_RESOLUTIONS: Record<string, string> = {
  TASK_MIGRATION_STATE_UNMAPPED:
    'Add `state_map: { "<meta.state>": "<a state the target version declares>" }` to the migration.',
  TASK_DEPENDENCY_CYCLE:
    'Remove one dependency along `meta.path`, or add the dependency the other way round.',
  TASK_DEPENDENCY_SELF: 'Name a different task in `depends_on_task_id`.',
  TASK_DEPENDENCY_TARGET_NOT_FOUND:
    'Name a task of the same project in `depends_on_task_id`, or a decision of the same project in `depends_on_decision_id`.',
  TASK_DEPENDENCY_CLOSED:
    'Add the dependency to an open task; a closed task waits on nothing.',
  TASK_DEPENDENCY_DECISION_SETTLED:
    'Name a decision that is still `queued`, `running` or `pending`; read its outcome with {{GET /decisions/{decision_id}}}.',
  TASK_LINK_SELF: 'Name a different task in `to_task_id`.',
  TASK_LINK_TARGET_NOT_FOUND:
    'Name a task of the same project in `to_task_id`.',
  TASK_GRAPH_TOO_LARGE:
    'Narrow the graph with `upstream_of`, `status=open`, `workflow_id` or `metadata`, or page through {{GET /tasks}} with the same filters.',
  TASK_STATE_FULL:
    'Move a task out of the state `meta.state` names, then retry; or raise its `max_tasks` with {{PATCH /workflows/{workflow_id}}} and move the task onto that version with {{POST /tasks/{task_id}/migrate}}.',
  TASK_MIGRATION_CONFLICT:
    'Let the dispatch settle or resolve the pending approval, then migrate again; a closed task stays on its version.',
};
