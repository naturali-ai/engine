import {
  authorize,
  evaluate,
  type LineEvent,
  type StepResult,
} from 'src/index';

import { reading, run, tick } from '../fixtures/line';
import { before } from './canonical';
import {
  type Exploring,
  JUST_BEFORE,
  type Move,
  NOW,
  type State,
} from './model';
import { requireModelledInput, requireModelledReading } from './modelled';

/** Whether the sweep of the host would take the line now. */
export const isDue = <W>(
  { defect }: Exploring<W>,
  { isUnseen, isHeld, isStopped, next_wake_at }: State<W>
): boolean => {
  return (
    isUnseen ||
    (next_wake_at !== null && next_wake_at <= NOW) ||
    (isHeld && !isStopped && defect !== 'a_release_wakes_nobody')
  );
};

/** Whether the state of the machine is past its deadline. */
export const isOverdue = <W>(
  { kind, config }: Exploring<W>,
  { line }: State<W>
): boolean => {
  const { memory } = line;
  const { timeout } = kind.machine.states[memory.state];
  if (!timeout) return false;
  const after = evaluate({ expression: timeout.after, scope: { config } });
  return memory.entered_at <= before(NOW, Number(after));
};

/** What the host lists for the executor. */
export const pendingOf = <W>(exploring: Exploring<W>, state: State<W>) => {
  if (exploring.defect === 'the_executor_reads_old_decisions') {
    return state.pending;
  }
  const isStopped =
    state.isStopped && exploring.defect !== 'the_executor_ignores_a_stop';
  return isStopped || isOverdue(exploring, state) ? null : state.pending;
};

/** The world changes far more often than what the step reads. */
const ANSWERS = new WeakMap<object, Map<string, StepResult>>();

/** What the line answers to an event, without the line taking it. */
export const ask = <W>(
  exploring: Exploring<W>,
  { line, readings, isStopped }: State<W>,
  event: LineEvent
): StepResult => {
  const { kind, config, decide = run } = exploring;
  const answers = ANSWERS.get(exploring) ?? new Map<string, StepResult>();
  ANSWERS.set(exploring, answers);
  const key = JSON.stringify([event, line, readings, isStopped]);
  const known = answers.get(key);
  if (known) return known;
  const { type, principal } = event;
  const verdict = authorize({ kind, config, type, principal });
  if (event !== tick && verdict !== 'allowed') {
    throw new Error(`the world sends "${type}" as somebody who may not`);
  }
  requireModelledInput(kind, event.input);
  const stop = isStopped ? { id: 'stop_1' } : undefined;
  const whole = { ...line, config };
  const answer = decide({ kind, line: whole, now: NOW, event, readings, stop });
  answers.set(key, answer);
  return answer;
};

export const isChange = <W>(from: State<W>, result: StepResult): boolean => {
  const { memory } = from.line;
  return (
    result.action !== null ||
    JSON.stringify(memory) !== JSON.stringify(result.line.memory)
  );
};

const wakeOf = <W>(args: {
  exploring: Exploring<W>;
  state: State<W>;
  isClock: boolean;
  result: StepResult;
}): string | null => {
  const { exploring, state, isClock, result } = args;
  const { wake_at } = result.record.decision;
  const consumes = exploring.defect === 'a_person_consumes_the_deadline';
  if (isClock || consumes) return wake_at;
  const [first] = [state.next_wake_at, wake_at]
    .filter((time) => {
      return time !== null;
    })
    .sort();
  return first ?? null;
};

/** The line takes the event, as the host would store it. */
export const take = <W>(args: {
  exploring: Exploring<W>;
  state: State<W>;
  event: LineEvent;
  result: StepResult;
}): State<W> => {
  const { exploring, state, event, result } = args;
  const { world } = exploring;
  const { action, record } = result;
  const { config: _, ...line } = { ...result.line, head: '' };
  const isClock = event === tick;
  const { state_from, state_to, status } = record.decision;
  const { open_action } = line.memory;
  const isOver =
    (state_from !== state_to || open_action === 0) &&
    exploring.defect !== 'the_executor_reads_old_decisions';
  return {
    ...state,
    line,
    pending: action ?? (isOver ? null : state.pending),
    isUnseen: state.isUnseen && !isClock,
    isHeld: isClock ? status === 'HELD' : state.isHeld,
    next_wake_at: wakeOf({ exploring, state, isClock, result }),
    waited: isClock ? 0 : state.waited,
    world: world.follow?.({ world: state.world, event, result }) ?? state.world,
  };
};

const record = <W>(
  { config }: Exploring<W>,
  state: State<W>,
  observes: NonNullable<Move<W>['observes']>
): State<W> => {
  const others = state.readings.filter(({ stream_id }) => {
    return stream_id !== observes.stream_id;
  });
  const { last_action, last_settle } = state.line;
  const last = Math.max(
    0,
    ...state.readings.map((other) => {
      return other.stream_id === observes.stream_id ? other.stream_seq : 0;
    }),
    ...[last_action, last_settle].map((anchor) => {
      return anchor?.seen[observes.stream_id] ?? 0;
    })
  );
  const observation = reading({
    observation_id: `${observes.stream_id}:${last + 1}`,
    subject: String(config.subject),
    observed_at: JUST_BEFORE,
    recorded_at: NOW,
    stream_seq: last + 1,
    ...observes,
  });
  requireModelledReading(state.readings, observation);
  return { ...state, readings: [...others, observation] };
};

const withdraw = <W>(state: State<W>, stream: string): State<W> => {
  const readings = state.readings.map((observation) => {
    return observation.stream_id === stream
      ? { ...observation, withdrawn_by: 'obs_w' }
      : observation;
  });
  return { ...state, readings };
};

/** What a move leaves, but for the event it sends. */
export const apply = <W>(
  exploring: Exploring<W>,
  state: State<W>,
  { world = state.world, observes, withdraws, executes }: Move<W>
): State<W> => {
  const { defect } = exploring;
  let next = { ...state, world };
  if (executes) next.pending = null;
  if (observes) {
    const isUnseen = defect !== 'a_reading_wakes_nobody' || state.isUnseen;
    next = { ...record(exploring, next, observes), isUnseen };
  }
  if (withdraws) {
    const isUnseen = defect !== 'a_withdrawal_wakes_nobody' || state.isUnseen;
    next = { ...withdraw(next, withdraws.stream_id), isUnseen };
  }
  return next;
};
