import type { Memory } from 'src/index';

import { sent } from '../fixtures/supervision';
import { FIRST_GENERATION, type Move, type World } from './model';

type Change = {
  /** The open proposal, and who really approved it. */
  proposal: { generation: number; by: string; approvals: string[] } | null;
  /** Changes made that the meter has not told of yet. */
  made: { generation: number }[];
};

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
  return world.made.flatMap(({ generation }, index) => {
    const left = { ...world, made: world.made.toSpliced(index, 1) };
    return [
      {
        label: 'the effect is recorded',
        world: left,
        observes: {
          stream_id: 'stream_m',
          name: 'change.applied',
          value: {},
          causation: `supervision:sup_1:${generation}`,
        },
      },
      { label: 'the effect is never recorded', world: left },
    ];
  });
};

/** People who propose and approve, and a change whose effect may go unseen. */
export const changeWorld: World<Change> = {
  initial: { proposal: null, made: [] },
  moves: ({ world, memory, pending }) => {
    const generation = memory.open_action;
    // More than two untold changes teach nothing new.
    const made = [...world.made, { generation }].slice(-2);
    return [
      ...byPeople(memory),
      ...byMeter(world),
      ...(pending
        ? [
            {
              label: 'the change is made',
              world: { ...world, made },
              executes: true as const,
            },
          ]
        : []),
    ];
  },
  follow: ({ world, event, result }) => {
    const { decision, generation } = result.record;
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
      : null;
  },
};
