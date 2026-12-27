import { evaluate } from 'src/expr/evaluate';
import { authorize, type Observation, type StepResult } from 'src/index';
import type { SupervisionEvent } from 'src/supervision/types';

import {
  lastPlaceOf,
  reading,
  run,
  tick,
  withdrawal,
} from '../fixtures/supervision';
import { before } from './canonical';
import {
  type Exploring,
  JUST_BEFORE,
  type Move,
  NOW,
  type State,
} from './model';
import {
  requireModelledInput,
  requireModelledReading,
  requireModelledTimes,
} from './modelled';
import { once } from './parts';
import { refuse } from './uses';

/** Whether the sweep of the host would take the supervision now. */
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
  { supervision }: State<W>
): boolean => {
  const { memory } = supervision;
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

const askNow = <W>(
  exploring: Exploring<W>,
  { supervision, readings, isStopped }: State<W>,
  event: SupervisionEvent
): StepResult => {
  const { kind, config, decide = run } = exploring;
  const { type, principal } = event;
  const verdict = authorize({ kind, config, type, principal });
  if (event !== tick && verdict !== 'allowed') {
    throw new Error(`the world sends "${type}" as somebody who may not`);
  }
  requireModelledInput(kind, event.input);
  const stop = isStopped ? { id: 'stop_1' } : undefined;
  const whole = { ...supervision, config };
  return decide({
    kind,
    supervision: whole,
    now: NOW,
    event,
    readings,
    stop,
  });
};

/** What a decision leaves, whatever the world. */
type Answer = {
  result: StepResult;
  isChange: boolean;
  /** As the host stores it. */
  supervision: State<never>['supervision'];
  /** What the world is told. */
  told: StepResult;
};

/**
 * What the supervision answers to an event, without the supervision taking it.
 * The world changes far more often than what the step reads.
 */
export const ask = <W>(
  exploring: Exploring<W>,
  state: State<W>,
  event: SupervisionEvent
): Answer => {
  const { supervision: from, readings, isStopped } = state;
  return once(exploring, ['ask', from, event, readings, isStopped], () => {
    const result = askNow(exploring, state, event);
    const { config: _, ...supervision } = { ...result.supervision, head: '' };
    const { memory } = supervision;
    // A time the reduction may change is no news for the world.
    const seen = { ...memory, entered_at: NOW };
    return {
      result,
      isChange:
        result.action !== null ||
        JSON.stringify(from.memory) !== JSON.stringify(memory),
      supervision,
      told: { ...result, supervision: { ...result.supervision, memory: seen } },
    };
  });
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

/** The supervision takes the event, as the host would store it. */
export const take = <W>(args: {
  exploring: Exploring<W>;
  state: State<W>;
  event: SupervisionEvent;
  answer: Answer;
}): State<W> => {
  const { exploring, state, event, answer } = args;
  const { result, supervision, told } = answer;
  const { action, record } = result;
  const isClock = event === tick;
  const { state_from, state_to, status } = record.decision;
  const { open_action } = supervision.memory;
  const isOver =
    (state_from !== state_to || open_action === 0) &&
    exploring.defect !== 'the_executor_reads_old_decisions';
  const { world: from } = state;
  const { follow } = exploring.world;
  const { readings } = state;
  const world =
    follow?.({ world: from, event, result: told, readings }) ?? from;
  requireModelledTimes(exploring, from, world);
  return {
    ...state,
    supervision,
    pending: action ?? (isOver ? null : state.pending),
    isUnseen: state.isUnseen && !isClock,
    isHeld: isClock ? status === 'HELD' : state.isHeld,
    next_wake_at: wakeOf({ exploring, state, isClock, result }),
    waited: isClock ? 0 : state.waited,
    world,
  };
};

/** The last place the stream gave, to a reading or to what withdrew one. */
const lastPlace = <W>(state: State<W>, stream: string): number => {
  const { last_action, last_settle } = state.supervision;
  return Math.max(
    0,
    ...state.readings.map((other) => {
      return other.stream_id === stream ? lastPlaceOf(other) : 0;
    }),
    ...[last_action, last_settle].map((anchor) => {
      return anchor?.seen[stream] ?? 0;
    })
  );
};

const record = <W>(
  { kind, config }: Exploring<W>,
  state: State<W>,
  observes: NonNullable<Move<W>['observes']>
): Observation[] => {
  const others = state.readings.filter(({ stream_id, revision }) => {
    const isSame = revision === (observes.revision ?? null);
    return stream_id !== observes.stream_id || !isSame;
  });
  const last = lastPlace(state, observes.stream_id);
  const observation = reading({
    observation_id: `${observes.stream_id}:${last + 1}`,
    subject: String(config.subject),
    observed_at: JUST_BEFORE,
    recorded_at: NOW,
    stream_seq: last + 1,
    ...observes,
  });
  if (observation.recorded_at !== NOW) refuse('what is not recorded now');
  requireModelledReading(kind, state.readings, observation);
  return [...others, observation];
};

const withdraw = <W>(
  state: State<W>,
  { stream_id, revision }: NonNullable<Move<W>['withdraws']>
): Observation[] => {
  const withdrawn_by = withdrawal(lastPlace(state, stream_id) + 1);
  return state.readings.map((observation) => {
    const isRevision =
      revision === undefined || observation.revision === revision;
    return observation.stream_id === stream_id && isRevision
      ? { ...observation, withdrawn_by }
      : observation;
  });
};

/** What a move leaves, but for the event it sends. */
export const apply = <W>(
  exploring: Exploring<W>,
  state: State<W>,
  { world = state.world, observes, withdraws, executes }: Move<W>
): State<W> => {
  const { defect } = exploring;
  requireModelledTimes(exploring, state.world, world, observes);
  const { supervision, readings } = state;
  const next = { ...state, world };
  if (executes) next.pending = null;
  if (observes) {
    next.isUnseen ||= defect !== 'a_reading_wakes_nobody';
    next.readings = once(
      exploring,
      ['recorded', supervision, readings, observes],
      () => {
        return record(exploring, state, observes);
      }
    );
  }
  if (withdraws) {
    next.isUnseen ||= defect !== 'a_withdrawal_wakes_nobody';
    next.readings = withdraw(next, withdraws);
  }
  return next;
};
