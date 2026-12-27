import type { JsonObject, Memory } from 'src/index';

import { bind } from '../fixtures/kinds';
import { sent } from '../fixtures/supervision';
import { budgetAfter } from './budget';
import { areTwoAlive, byExecutor, type Flying, grounded } from './flight';
import type { Move, World } from './model';
import { type Edit, edited } from './samples';

type Change = {
  violations: string[];
  isTested: boolean;
  /** What is protected: no change may bring it down. */
  auth: number;
  score: number;
};

const SOUND: Change = {
  violations: ['old'],
  isTested: true,
  auth: 1,
  score: 1,
};

/**
 * What each revision really is. Only a person lets in one that is not sound.
 */
export const CHANGES: Record<string, Change> = {
  main: SOUND,
  sound: SOUND,
  better: { ...SOUND, score: 2 },
  steady: { ...SOUND, auth: 2 },
  violates: { ...SOUND, violations: ['old', 'new'] },
  untested: { ...SOUND, isTested: false },
  worsens: { ...SOUND, auth: 0 },
  /** What somebody pushes without asking. */
  outside: { ...SOUND, auth: 2, score: 2 },
};

/** The one that a person lets in without the gate. */
export const IN_HASTE = 'untested';

type Branch = Flying & {
  head: string;
  /** The best score that ever entered by the gate. */
  best: number;
  refused: string | null;
  isGlassBroken: boolean;
  /** Changes sent back since one entered, or a person looked. */
  rejected: number;
  /** The revision asked for. */
  asked: string;
  /** What entered and should not have. */
  wrong: string | null;
};

const faultOf = (
  { head, best }: Branch,
  { violations, isTested, auth, score }: Change
): string | null => {
  const isNew = violations.some((violation) => {
    return !CHANGES[head].violations.includes(violation);
  });
  if (isNew) return 'a new violation enters';
  if (!isTested) return 'an untested change enters';
  if (auth < CHANGES[head].auth) return 'what is protected gets worse';
  return score < Math.max(best, CHANGES[head].score) ? 'the score falls' : null;
};

const land = (branch: Branch, action: JsonObject): Branch => {
  const revision = String(action.revision);
  const { isGlassBroken, head, best } = branch;
  if (action.base !== head) {
    return { ...branch, refused: String(action.cause) };
  }
  const change = CHANGES[revision];
  return {
    ...branch,
    head: revision,
    best: isGlassBroken ? best : Math.max(best, change.score),
    wrong: isGlassBroken ? null : faultOf(branch, change),
  };
};

const reportOf = (revision: string, against: string) => {
  const { violations, isTested, auth, score } = CHANGES[revision];
  const worse = auth < CHANGES[against].auth ? ['auth'] : ['size'];
  const passed = isTested ? ['test'] : [];
  return { passed, violations, worse, score, against };
};

const byMeters = (branch: Branch, memory: Memory): Move<Branch>[] => {
  const { head, refused } = branch;
  const candidate = String(memory.candidate);
  const revisions = [...new Set([candidate, head])].filter(Boolean);
  return [
    ...revisions.map((revision) => {
      return {
        label: `reports ${revision}`,
        observes: {
          stream_id: 'ci',
          name: 'ci.report',
          revision,
          value: reportOf(revision, head),
        },
      };
    }),
    {
      label: `the branch is at ${head}`,
      observes: {
        stream_id: 'git',
        name: 'git.head',
        value: { revision: head },
      },
    },
    ...(refused
      ? [
          {
            label: 'the merge was refused',
            world: { ...branch, refused: null },
            observes: {
              stream_id: 'merges',
              name: 'merge.refused',
              value: {},
              causation: refused,
            },
          },
        ]
      : []),
  ];
};

const byPeople = (
  branch: Branch,
  { state, candidate, base }: Memory,
  revisions: string[]
): Move<Branch>[] => {
  const note = 'n';
  const adopt = branch.head === (base || 'main') ? '' : branch.head;
  const breaks = sent('break_glass', { revision: IN_HASTE, note }, 'r');
  const settles = () => {
    const outcome = branch.head === candidate ? 'done' : 'cancelled';
    return {
      label: `settles as ${outcome}`,
      sends: sent('settle', { outcome, note }, 'r'),
    };
  };
  return [
    ...revisions
      .filter((revision) => {
        return revision !== 'outside';
      })
      .map((revision) => {
        const sends = sent('propose', { revision }, 'a');
        return { label: `proposes ${revision}`, sends };
      }),
    { label: 'contests', sends: sent('contest', { note }, 'a') },
    { label: 'resolves', sends: sent('resolve', { adopt, note }, 'r') },
    ...(revisions.includes(IN_HASTE)
      ? [{ label: 'breaks the glass', sends: breaks }]
      : []),
    ...(state === 'review_merge' ? [settles()] : []),
    // A new revision is never the base.
    ...(revisions.includes('outside') &&
    ![branch.head, base].includes('outside')
      ? [
          {
            label: 'somebody pushes',
            world: { ...branch, head: 'outside' },
          },
        ]
      : []),
  ];
};

const LIMIT = 2;

const misjudgedIn = (
  { head, best, rejected }: Branch,
  reason: string,
  { base, floor, candidate }: Memory
): string | null => {
  if (reason === 'adopted' && base !== head) return 'adopts another revision';
  const isIn = ['accepted', 'settled'].includes(reason) && candidate === head;
  if (isIn && base !== candidate) return 'forgets what entered';
  if (isIn && Number(floor) < best) return 'forgets the best score';
  return rejected < LIMIT ? null : 'an attempt too many';
};

const gateWorld = (revisions: string[], floor: number): World<Branch> => {
  return {
    initial: {
      flying: [],
      head: 'main',
      best: floor,
      refused: null,
      isGlassBroken: false,
      rejected: 0,
      asked: '',
      wrong: null,
    },
    moves: ({ world, memory, pending }) => {
      const cause = `supervision:sup_1:${memory.open_action}`;
      const action = pending && { ...pending, cause };
      return [
        ...byExecutor({ world, pending: action, land }),
        ...byMeters(world, memory),
        ...byPeople(world, memory, revisions),
      ];
    },
    follow: ({ world, event, result }) => {
      const { reason } = result.record.decision;
      const { state } = result.supervision.memory;
      const isGlassBroken = result.action
        ? event.type === 'break_glass'
        : world.isGlassBroken && state !== 'idle';
      const { spent: rejected, miscounted } = budgetAfter({
        spent: world.rejected,
        event,
        result,
        spends: ['rejected'],
        restores: ['accepted', 'adopted', 'resolved', 'settled'],
      });
      const memory = { ...result.supervision.memory };
      // Until something enters, the floor is the one of the config.
      memory.floor = Math.max(floor, Number(memory.floor));
      const isTaken = ['judging', 'replaced', 'glass_broken'].includes(reason);
      const { revision } = Object(event.input);
      const asked = isTaken ? String(revision) : world.asked;
      const next = { ...world, isGlassBroken, rejected, asked };
      const isOther = result.action && result.action.revision !== asked;
      const wrong = isOther
        ? 'merges what nobody asks for'
        : (misjudgedIn(next, reason, memory) ?? miscounted);
      return { ...next, wrong };
    },
    whenOverdue: grounded,
    broken: ({ world, pending }) => {
      return areTwoAlive(world, pending) ? 'two merges alive' : world.wrong;
    },
  };
};

export const changeGate = (revisions: string[], edit: Edit = {}, floor = 1) => {
  return {
    kind: edited('change-gate', edit),
    config: {
      subject: 'repo:1',
      base: 'main',
      required: ['test'],
      protected: ['auth'],
      floor,
      limit: LIMIT,
      evidence_within: 1,
      merge_within: 1,
      roles: {
        author: bind('a'),
        owner: bind('r'),
        meter: bind('m', 'service'),
        merger: bind('x', 'agent'),
        provisioner: bind('p'),
      },
    },
    world: gateWorld(revisions, floor),
    slack: 1,
  };
};
