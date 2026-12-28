/** What to do about what supervisions, their kinds and observations refuse. */
export const SUPERVISION_RESOLUTIONS: Record<string, string> = {
  KIND_INVALID:
    'Fix every problem `meta.problems` lists and publish the kind again.',
  KIND_VERSION_EXISTS: 'Publish the changed content under the next `version`.',
  SUPERVISION_ACTION_OPEN:
    'Wait for the action to be confirmed, or settle it, and close the supervision then.',
  SUPERVISION_BUSY:
    'Wait `meta.retry_after_ms`, then send the same event with the same `id`.',
  SUPERVISION_CLOCK_REGRESSED:
    'Send the same event again once the clock of the database is past `meta.last_evaluated_at`.',
  SUPERVISION_CLOSED:
    'Create another supervision of the subject with {{POST /supervisions}}.',
  SUPERVISION_CONFIG_INVALID:
    'Fix every problem `meta.problems` lists and create the supervision again.',
  SUPERVISION_EVENT_REUSED: 'Send a new event under an `id` of its own.',
  SUPERVISION_KIND_UNSUPPORTED:
    'Publish the kind under another `key`, by the `evaluator` of this server, with {{POST /supervision-kinds}}, and supervise the subject by it.',
  SUPERVISION_READERS_EXCEEDED:
    'Close supervisions that no longer matter, or observe a narrower `subject`.',
  LEGAL_HOLD_ACTIVE:
    'Find the active ones with {{GET /legal-holds}}. Once the duty to keep ends, a person releases each with {{POST /legal-holds/{hold_id}/release}}.',
  SUPERVISION_OPEN:
    'Close each supervision `meta.supervision_ids` names with {{POST /supervisions/{supervision_id}/events}} and erase again.',
  SUPERVISION_ROLE_FORBIDDEN:
    'Read the config with {{GET /supervisions/{supervision_id}}} and ask whoever holds the role to send it. To release a stop or a legal hold, sign in as a person.',
  SUPERVISION_ROLE_OVERLAP:
    'Bind each of the roles to a principal of another person, agent or service. Two keys of one user, or of one service, are the same one.',
  SUPERVISION_STALE:
    'Read the supervision with {{GET /supervisions/{supervision_id}}}, decide again, and send a new event with its `generation`.',
  SUPERVISION_SUBJECT_TAKEN:
    'Find the open one with {{GET /supervisions}} by `kind` and `subject`, and use it or close it first.',
  OBSERVATION_BUSY:
    'Wait `meta.retry_after_ms`, then send the same observation again.',
  OBSERVATION_FUTURE:
    'Check the clock of whatever measured it. Never replace `observed_at` with the time of sending: the age of a reading counts from when it was measured.',
  OBSERVATION_OUT_OF_ORDER:
    'Drop the reading: a later one stands. If that one is wrong, withdraw it with {{POST /observations}} and send this one again. An observer that sends several readings of one `subject` and `name` sends them in the order they were measured.',
  OBSERVATION_WITHDRAW_INVALID:
    'List the readings of that `subject` and `name` with {{GET /observations}}, and withdraw the last one not withdrawn, or record a new one.',
  OBSERVATION_WITHDRAW_FORBIDDEN:
    'Ask who made the observation to withdraw it, or record a reading of your own.',
};
