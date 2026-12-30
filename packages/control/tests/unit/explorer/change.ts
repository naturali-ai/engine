import type { Memory, Observation } from 'src/index';

import { sent } from '../fixtures/supervision';
import { FIRST_GENERATION, type Move, type World } from './model';

type Change = {
  /** The open proposal, and who really approved it. */
  proposal: { generation: number; by: string; approvals: string[] } | null;
  /** Changes made or refused that the meter has not told of yet. */
  untold: Told[];
  wrong: string | null;
};

type Told = { generation: number; applied: boolean };

const APPROVERS = ['ana', 'bia', 'caio'];

/** A proposal that was never this one. */
const OTHER = FIRST_GENERATION;

const byPeople = (memory: Memory): Move<Change>[] => {
  const propose = sent('propose', { change: 'x' }, 'ana');
  const approvals = APPROVERS.flatMap((user) => {
    return [Number(memory.proposal) || OTHER, OTHER].map((proposal) => {
      const sends = sent('approve', { proposal }, user);
      const which = proposal === OTHER ? 'another' : 'it';
      return { label: `${user} approves ${which}`, sends };
    });
  });
  const settle = sent('settle', { outcome: 'done' }, 'bia');
  return [
    { label: 'ana proposes', sends: propose },
    ...approvals,
    { label: 'bia settles', sends: settle },
  ];
};

const byMeter = (world: Change): Move<Change>[] => {
  return world.untold.flatMap(({ generation, applied }, index) => {
    const left = { ...world, untold: world.untold.toSpliced(index, 1) };
    return [
      {
        label: applied ? 'the effect is recorded' : 'the refusal is recorded',
        world: left,
        observes: {
          stream_id: 'stream_m',
          name: 'change.applied',
          value: { applied },
          causation: `supervision:sup_1:${generation}`,
        },
      },
      { label: 'nothing is recorded', world: left },
    ];
  });
};

/** Whether the supervision says of a change what no reading says. */
const misreadIn = (reason: string, readings: Observation[]): string | null => {
  const isTold = (applied: boolean) => {
    return readings.some(({ value }) => {
      return Object(value).applied === applied;
    });
  };
  if (reason === 'executed' && !isTold(true)) {
    return 'takes a change that was not made as executed';
  }
  return reason === 'not_applied' && !isTold(false)
    ? 'takes a change that was made as not applied'
    : null;
};

/** People who propose and approve, and a change whose effect may go unseen. */
export const changeWorld: World<Change> = {
  initial: { proposal: null, untold: [], wrong: null },
  moves: ({ world, memory, pending }) => {
    const generation = memory.open_action;
    const outcomes = [
      { label: 'the change is made', applied: true },
      { label: 'the change is refused', applied: false },
    ];
    return [
      ...byPeople(memory),
      ...byMeter(world),
      ...(pending
        ? outcomes.map(({ label, applied }) => {
            // More than two untold changes teach nothing new.
            const untold = [...world.untold, { generation, applied }];
            const next = { ...world, untold: untold.slice(-2) };
            return { label, world: next, executes: true as const };
          })
        : []),
    ];
  },
  follow: ({ world: before, event, result, readings }) => {
    const { decision, generation } = result.record;
    const wrong = before.wrong ?? misreadIn(decision.reason, readings);
    const world = { ...before, wrong };
    const { id: by } = event.principal;
    const isEnded = ['idle', 'expired'].includes(decision.state_to);
    if (isEnded) return { ...world, proposal: null };
    if (decision.reason === 'proposed') {
      return { ...world, proposal: { generation, by, approvals: [] } };
    }
    const { proposal } = world;
    const isApproval =
      proposal !== null &&
      event.type === 'approve' &&
      JSON.stringify(event.input) ===
        JSON.stringify({ proposal: proposal.generation }) &&
      by !== proposal.by;
    if (!isApproval) return world;
    const approvals = [...new Set([...proposal.approvals, by])].sort();
    return { ...world, proposal: { ...proposal, approvals } };
  },
  broken: ({ world, pending }) => {
    const approvals = world.proposal?.approvals ?? [];
    return pending && approvals.length < 2
      ? 'acts without two approvals'
      : world.wrong;
  },
};
