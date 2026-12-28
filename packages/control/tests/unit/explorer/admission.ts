import type { Memory, StepResult } from 'src/index';
import type { SupervisionEvent } from 'src/supervision/types';

import { bind } from '../fixtures/kinds';
import { sent } from '../fixtures/supervision';
import type { Move, World } from './model';
import { type Edit, edited } from './samples';

type Answer = { status: string; allow?: string[] };

const allows = (...allow: string[]): Answer => {
  return { status: 'OK', allow };
};

/** What each port may say of a round. */
export const PORTS: Record<string, Answer[]> = {
  tests: [allows('read', 'write'), { status: 'BLOCKED', allow: ['read'] }],
  manual: [allows('read')],
  operation: [allows('read', 'write'), { status: 'REVIEW', allow: [] }],
};

/** Ports that refuse, whether or not they list actions. */
export const REFUSING: Record<string, Answer[]> = {
  tests: [allows('read', 'write'), { status: 'BLOCKED' }],
  manual: [allows('read'), { status: 'BLOCKED', allow: ['read'] }],
  operation: [allows('read'), { status: 'BLOCKED', allow: ['read'] }],
};

const odd = [allows('read'), { status: 'ERROR', allow: ['read'] }];

/** Ports that may each answer what no rule knows. */
export const ODD: Record<string, Answer[]> = {
  tests: odd,
  manual: odd,
  operation: odd,
};

const greedy = [allows('read', 'delete')];

/** Ports that all allow what nobody may ask for. */
export const GREEDY: Record<string, Answer[]> = {
  tests: [allows('read'), ...greedy],
  manual: greedy,
  operation: greedy,
};

/**
 * Ports that agree on nothing, one that allows too much, and one that goes back
 * on its answer.
 */
export const APART: Record<string, Answer[]> = {
  tests: [allows('read'), allows('read', 'delete')],
  manual: [allows('write'), { status: 'WAIT', allow: [] }],
  operation: [allows('read', 'write')],
};

type Round = {
  /** The token of the round the ports were asked in, and of the one before. */
  round: string;
  before: string;
  /** What the ports said in this round. */
  said: Record<string, Answer>;
  wrong: string | null;
};

const byPorts = (world: Round, ports: typeof PORTS): Move<Round>[] => {
  const { round, before, said } = world;
  return Object.entries(ports).flatMap(([port, answers]) => {
    return answers.flatMap((answer) => {
      const observes = {
        stream_id: port,
        name: `port.${port}`,
        value: answer,
      };
      const label = `${port} says ${answer.status}`;
      const now = {
        label,
        world: { ...world, said: { ...said, [port]: answer } },
        observes: { ...observes, causation: round },
      };
      const late = {
        label: `${label} to the round before`,
        observes: { ...observes, causation: before },
      };
      const isLate = before && answer.status === 'OK';
      return [...(round ? [now] : []), ...(isLate ? [late] : [])];
    });
  });
};

const withoutManual = ({ manual: _, ...others }: Round['said']) => {
  return others;
};

const byPeople = ({ state }: Memory): Move<Round>[] => {
  const open = (target: string, allow: string[]) => {
    const sends = sent('open', { target, allow }, 'a');
    return { label: `opens for ${allow.join()}`, sends };
  };
  const settle = sent('settle', { outcome: 'cancelled', note: 'n' }, 'r');
  return [
    open('t', ['read', 'write', 'delete', 'admin']),
    open('u', ['delete']),
    ...(['referred', 'review'].includes(state)
      ? [{ label: 'settles', sends: settle }]
      : []),
  ];
};

/** Whether every port of this round allows every action. */
const isAllowed = ({ said }: Round, ports: string[], allowed: unknown) => {
  const actions = Array.isArray(allowed) ? allowed : [];
  if (actions.length === 0 || actions.includes('delete')) return false;
  return ports.every((port) => {
    const { status = '', allow = [] } = said[port] ?? {};
    return (
      status === 'OK' &&
      actions.every((action) => {
        return allow.includes(String(action));
      })
    );
  });
};

const misopenedIn = (
  { input }: SupervisionEvent,
  { action, supervision, record }: StepResult
): string | null => {
  const isOpened = ['collecting', 'nothing_asked'];
  if (!isOpened.includes(record.decision.reason)) return null;
  const { target } = Object(input);
  const { memory } = supervision;
  if (String(memory.allowed) !== '') return 'keeps the answer of a round';
  const isOther =
    memory.target !== target || (action && action.target !== target);
  if (isOther) return 'asks of another target';
  const isMore = action && String(action.allow) !== 'read,write';
  return isMore ? 'asks for what no rule allows' : null;
};

const admissionWorld = (ports: typeof PORTS): World<Round> => {
  return {
    initial: { round: '', before: '', said: {}, wrong: null },
    moves: ({ world, memory, pending }) => {
      const round = `supervision:sup_1:${memory.open_action}`;
      const asked = { ...world, round, said: {} };
      return [
        ...byPorts(world, ports),
        ...(world.said.manual
          ? [
              {
                label: 'manual takes it back',
                world: { ...world, said: withoutManual(world.said) },
                withdraws: { stream_id: 'manual' },
              },
            ]
          : []),
        ...byPeople(memory),
        ...(pending
          ? [
              {
                label: 'the ports are asked',
                world: asked,
                executes: true as const,
              },
            ]
          : []),
      ];
    },
    follow: ({ world, event, result }) => {
      const wrongly = event.type === 'open' && misopenedIn(event, result);
      if (wrongly) return { ...world, wrong: wrongly };
      const { state_from, state_to, reason } = result.record.decision;
      if (state_to !== 'idle' || state_from === 'idle') return world;
      const before = world.round || world.before;
      const over = { ...world, round: '', before, said: {} };
      if (reason !== 'eligible') return over;
      const { allowed } = result.supervision.memory;
      const isRight = isAllowed(world, Object.keys(ports), allowed);
      const wrong = isRight ? null : 'admits what a port does not allow';
      return { ...over, wrong };
    },
    broken: ({ world }) => {
      return world.wrong;
    },
  };
};

export const composedAdmission = (ports = PORTS, edit: Edit = {}) => {
  return {
    kind: edited('composed-admission', edit),
    config: {
      subject: 'plan:1',
      allow: ['read', 'write', 'delete', 'unasked'],
      quality_allow: ['read', 'write', 'admin', 'unasked'],
      answer_within: 1,
      roles: {
        requester: bind('a'),
        owner: bind('r'),
        tests: bind('m', 'service'),
        manual: bind('m', 'service'),
        operation: bind('m', 'service'),
        collector: bind('x', 'agent'),
        provisioner: bind('p'),
      },
    },
    world: admissionWorld(ports),
    slack: 1,
  };
};
