import type { JsonObject, Memory } from 'src/index';

import { bind } from '../fixtures/kinds';
import { sent } from '../fixtures/supervision';
import { budgetAfter } from './budget';
import { areTwoAlive, byExecutor, type Flying, grounded } from './flight';
import type { Move, World } from './model';
import { type Edit, edited } from './samples';

type Change = {
  passed: string[];
  failed: string[];
  /** Checks that its report makes everybody owe from then on. */
  promote: string[];
  imports: string[];
};

const PLAIN: Change = {
  passed: ['owed', 'test'],
  failed: [],
  promote: [],
  imports: ['a', 'b'],
};

/** What each revision really is. */
const CHANGES: Record<string, Change> = {
  main: PLAIN,
  outside: PLAIN,
  plain: PLAIN,
  again: PLAIN,
  reduces: { ...PLAIN, imports: ['a'] },
  keeps: { ...PLAIN, imports: ['a'] },
  imports: { ...PLAIN, imports: ['a', 'b', 'c'] },
  fails: { ...PLAIN, passed: ['owed'], failed: ['test'], promote: ['owed'] },
  spoils: { ...PLAIN, failed: ['extra'] },
  silent: { ...PLAIN, passed: ['test', 'other'], promote: ['other'] },
  clean: { ...PLAIN, imports: [] },
  bare: { ...PLAIN, imports: [] },
};

type Reference = Flying & {
  at: string;
  /** The checks that a report made everybody owe. */
  owed: string[];
  debt: string[];
  /** Changes since the debt last fell. */
  since: number;
  /** So many changes at most until the debt falls, or 0 for ever. */
  every: number;
  /** Changes sent back since one entered, or a person looked. */
  rejected: number;
  /** The revision asked for, and the last that landed. */
  asked: string;
  landed: string;
  wrong: string | null;
};

const isDueIn = (
  { debt, since, every }: Reference,
  { imports }: Change
): boolean => {
  const isKept = every > 0 && imports.length > 0;
  return isKept && imports.length >= debt.length && since + 1 >= every;
};

const faultOf = (reference: Reference, change: Change): string | null => {
  const { owed, debt } = reference;
  const { passed, failed, imports } = change;
  const isMissing = ['test', ...owed].some((check) => {
    return !passed.includes(check);
  });
  if (isMissing) return 'a change enters without a check it owes';
  if (failed.length > 0) return 'a change enters with a failed check';
  const isNew = imports.some((module) => {
    return !debt.includes(module);
  });
  if (isNew) return 'a forbidden import enters';
  return isDueIn(reference, change) ? 'the debt is not reduced in time' : null;
};

const land = (reference: Reference, action: JsonObject): Reference => {
  const { at, debt, since } = reference;
  const revision = String(action.revision);
  if (action.base !== at) return reference;
  const change = CHANGES[revision];
  const { length } = change.imports;
  const isReduced = length === 0 || length < debt.length;
  return {
    ...reference,
    at: revision,
    landed: revision,
    debt: change.imports,
    since: isReduced ? 0 : since + 1,
    wrong: faultOf(reference, change),
  };
};

const byMeters = (
  { at }: Reference,
  { candidate }: Memory
): Move<Reference>[] => {
  const revision = String(candidate);
  const change = CHANGES[revision];
  const reports: Move<Reference>[] = change
    ? [
        {
          label: `reports ${revision}`,
          observes: {
            stream_id: 'ci',
            name: 'ci.report',
            revision,
            value: {
              passed: change.passed,
              failed: change.failed,
              promote: change.promote,
            },
          },
        },
        {
          label: `analyses ${revision}`,
          observes: {
            stream_id: 'analyser',
            name: 'arch.imports',
            revision,
            value: { forbidden: change.imports },
          },
        },
      ]
    : [];
  return [
    ...reports,
    {
      label: `the reference is at ${at}`,
      observes: { stream_id: 'git', name: 'git.ref', value: { revision: at } },
    },
  ];
};

const fromOutside = (
  reference: Reference,
  { base }: Memory
): Move<Reference>[] => {
  // A new revision is never the base.
  if ([reference.at, base].includes('outside')) return [];
  const world = { ...reference, at: 'outside' };
  return [{ label: 'somebody moves the reference', world }];
};

const byPeople = (
  reference: Reference,
  { state, candidate, base }: Memory,
  revisions: string[]
): Move<Reference>[] => {
  const { at, since } = reference;
  const note = 'n';
  const adopt = at === (base || 'main') ? '' : at;
  const outcome = at === candidate ? 'done' : 'cancelled';
  return [
    ...revisions.map((revision) => {
      const sends = sent('check', { revision }, 'a');
      return { label: `asks to check ${revision}`, sends };
    }),
    ...(state === 'review'
      ? [
          {
            label: adopt ? 'adopts what is there' : 'resolves',
            world: { ...reference, flying: [], since: adopt ? 0 : since },
            sends: sent('resolve', { adopt, note }, 'r'),
          },
        ]
      : []),
    ...(state === 'late'
      ? [
          {
            label: 'resolves before the clock runs',
            sends: sent('resolve', { adopt: '', note }, 'r'),
          },
        ]
      : []),
    ...(state === 'review_integration'
      ? [
          {
            label: `settles as ${outcome}`,
            sends: sent('settle', { outcome, note }, 'r'),
          },
        ]
      : []),
  ];
};

/** What the owner says is no longer due, which counts between changes. */
const retiring = (
  reference: Reference,
  { state }: Memory
): Move<Reference>[] => {
  return reference.owed.map((check) => {
    const sends = sent('retire', { checks: [check], note: 'n' }, 'r');
    const label = `retires ${check}`;
    if (state !== 'idle' && state !== 'review') return { label, sends };
    const owed = reference.owed.filter((other) => {
      return other !== check;
    });
    const flying = state === 'review' ? [] : reference.flying;
    return { label, sends, world: { ...reference, owed, flying } };
  });
};

const LIMIT = 2;

const misjudgedIn = (
  reference: Reference,
  reason: string,
  { base, candidate }: Memory
): string | null => {
  const { at, landed, rejected } = reference;
  if (reason === 'reduce' && !isDueIn(reference, CHANGES[String(candidate)])) {
    return 'asks for less debt before it is due';
  }
  if (reason === 'integrated' && landed !== candidate) {
    return 'takes in what never landed';
  }
  if (reason === 'adopted' && base !== at) return 'adopts another revision';
  return rejected > LIMIT ? 'an attempt too many' : null;
};

const evolutionWorld = (
  revisions: string[],
  every: number
): World<Reference> => {
  const isShared = revisions.includes('outside');
  const own = revisions.filter((revision) => {
    return revision !== 'outside';
  });
  return {
    initial: {
      flying: [],
      at: 'main',
      owed: [],
      debt: ['a', 'b'],
      since: 0,
      every,
      rejected: 0,
      asked: '',
      landed: '',
      wrong: null,
    },
    moves: ({ world, memory, pending }) => {
      return [
        ...byExecutor({ world, pending, land }),
        ...byMeters(world, memory),
        ...byPeople(world, memory, own),
        ...retiring(world, memory),
        ...(isShared ? fromOutside(world, memory) : []),
      ];
    },
    follow: ({ world, event, result }) => {
      const { decision, inputs } = result.record;
      const { state_from, reason } = decision;
      const { memory } = result.supervision;
      const [report] = inputs;
      const isTold = state_from === 'judging' && report.status === 'ok';
      const taught = isTold ? CHANGES[world.asked].promote : [];
      const { spent: rejected, miscounted } = budgetAfter({
        spent: world.rejected,
        event,
        result,
        spends: ['reduce', 'repair'],
        restores: [
          'accepted',
          'adopted',
          'resolved',
          'settled',
          ...(state_from === 'review' ? ['retired'] : []),
        ],
      });
      const isTaken = ['judging', 'replaced'].includes(reason);
      const { revision } = Object(event.input);
      const asked = isTaken ? String(revision) : world.asked;
      const next = { ...world, asked, rejected };
      const isOther = result.action && result.action.revision !== asked;
      return {
        ...next,
        owed: [...new Set([...world.owed, ...taught])],
        landed: memory.state === 'idle' ? '' : world.landed,
        wrong: isOther
          ? 'takes in what nobody asks for'
          : (misjudgedIn(next, reason, memory) ?? miscounted),
      };
    },
    whenOverdue: grounded,
    broken: ({ world, pending }) => {
      return areTwoAlive(world, pending) ? 'two changes alive' : world.wrong;
    },
  };
};

export const evolutionLine = (
  revisions: string[],
  edit: Edit = {},
  reduce_every = 2
) => {
  return {
    kind: edited('evolution-line', edit),
    config: {
      subject: 'repo:1',
      base: 'main',
      debt: ['a', 'b'],
      checks: ['test'],
      reduce_every,
      limit: LIMIT,
      evidence_within: 1,
      integrate_within: 1,
      roles: {
        author: bind('a'),
        owner: bind('r'),
        ci: bind('m', 'service'),
        analyser: bind('m', 'service'),
        reader: bind('m', 'service'),
        integrator: bind('x', 'agent'),
        provisioner: bind('p'),
      },
    },
    world: evolutionWorld(revisions, reduce_every),
    slack: 1,
  };
};
