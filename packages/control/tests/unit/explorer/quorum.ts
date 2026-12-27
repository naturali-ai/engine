import type { JsonObject, Memory, Observation, StepResult } from 'src/index';

import { bind } from '../fixtures/kinds';
import { sent } from '../fixtures/supervision';
import { budgetAfter } from './budget';
import { areTwoAlive, byExecutor, type Flying, grounded } from './flight';
import type { Move, World } from './model';
import { type Edit, edited } from './samples';

/** Two credentials of one origin, one of another, and a model that infers. */
const SOURCES: Record<string, { origin: string; kind: 'agent' | 'service' }> = {
  one: { origin: 'north', kind: 'service' },
  two: { origin: 'north', kind: 'service' },
  three: { origin: 'south', kind: 'service' },
  model: { origin: 'west', kind: 'agent' },
};

const MINIMUM = 2;
const LIMIT = 2;

type Facts = Flying & {
  /** What each source says now. */
  said: Record<string, string>;
  /** Effects in the catalog that nobody told of yet. */
  made: { text: string; cause: string }[];
  /** What the catalog holds. */
  catalog: string;
  /** Proposals sent back since one was right, or a person looked. */
  rejected: number;
  wrong: string | null;
};

const observerOf = (id: string): Observation['observer'] => {
  const { kind } = SOURCES[id];
  return { type: 'service', id, kind, identity: `svc:${id}` };
};

const land = (facts: Facts, { text, cause }: JsonObject): Facts => {
  const effect = { text: String(text), cause: String(cause) };
  const made = [...facts.made, effect].slice(-1);
  return { ...facts, made, catalog: effect.text };
};

const bySources = (facts: Facts, ids: string[]): Move<Facts>[] => {
  const { said } = facts;
  return ids.flatMap((id) => {
    const { [id]: spoken, ...others } = said;
    const says = ['x', 'y']
      .filter((text) => {
        // Of many, only one changes, so that the states are few.
        const isFixed = ids.length > 2 && id !== 'two';
        return text !== spoken && !(isFixed && text === 'y');
      })
      .map((text) => {
        return {
          label: `${id} says ${text}`,
          world: { ...facts, said: { ...others, [id]: text } },
          observes: {
            stream_id: id,
            name: 'fact.value',
            value: { text },
            observer: observerOf(id),
          },
        };
      });
    const withdraws = {
      label: `${id} takes it back`,
      world: { ...facts, said: others },
      withdraws: { stream_id: id },
    };
    return spoken && id === 'three' ? [...says, withdraws] : says;
  });
};

const byReader = (facts: Facts, { open_action }: Memory): Move<Facts>[] => {
  const read = facts.made.flatMap(({ text, cause }) => {
    // It may hold something else than what was sent, until a person looks.
    const texts = open_action === 0 ? [text] : [text, 'cut'];
    return texts.map((held) => {
      return { text: held, cause };
    });
  });
  return read.map(({ text, cause }) => {
    return {
      label: `the catalog is read: ${text}`,
      world: {
        ...facts,
        made: [],
        catalog: open_action === 0 ? facts.catalog : text,
      },
      observes: {
        stream_id: 'catalog',
        name: 'catalog.value',
        value: { text },
        causation: cause,
      },
    };
  });
};

const byPeople = (
  facts: Facts,
  { state, candidate, published }: Memory
): Move<Facts>[] => {
  const note = 'n';
  const resolve = (withdraws: boolean) => {
    return sent('resolve', { withdraws, note }, 'r');
  };
  const outcome = facts.catalog === candidate ? 'done' : 'cancelled';
  return [
    { label: 'proposes x', sends: sent('propose', { text: 'x' }, 'a') },
    { label: 'proposes y', sends: sent('propose', { text: 'y' }, 'a') },
    ...(state === 'review'
      ? [
          { label: 'resolves', sends: resolve(false) },
          {
            label: 'withdraws it',
            world: { ...facts, catalog: '' },
            sends: resolve(true),
          },
        ]
      : []),
    ...(state === 'review_publication'
      ? [
          {
            label: `settles as ${outcome}`,
            world: {
              ...facts,
              catalog: String(outcome === 'done' ? candidate : published),
            },
            sends: sent('settle', { outcome, note }, 'r'),
          },
        ]
      : []),
  ];
};

/** Whether enough origins that are not models say it, and none another. */
const isSupported = ({ said }: Facts, text: JsonObject[string]): boolean => {
  const real = Object.entries(said).filter(([id]) => {
    return SOURCES[id].kind === 'service';
  });
  const origins = real.map(([id]) => {
    return SOURCES[id].origin;
  });
  const isOne = real.every(([, each]) => {
    return each === text;
  });
  return isOne && new Set(origins).size >= MINIMUM;
};

const isSaid = ({ said }: Facts, text: JsonObject[string]): boolean => {
  return Object.entries(said).some(([id, each]) => {
    return SOURCES[id].kind === 'service' && each === text;
  });
};

const misjudgedIn = (
  facts: Facts,
  reason: string,
  { state, published }: Memory
): string | null => {
  const isRight = isSupported(facts, published);
  if (reason === 'sources_changed' && isRight) {
    return 'asks about what its sources still say';
  }
  if (state !== 'idle') return null;
  if (reason === 'sources_changed') return 'nobody looks at what changed';
  if (published !== facts.catalog) return 'nobody watches what is published';
  const isKept = reason === 'idle' && published !== '';
  return isKept && !isRight ? 'keeps what lost its quorum' : null;
};

const faultOf = (
  facts: Facts,
  { action, record, supervision }: StepResult
): string | null => {
  if (action) {
    const isRight = isSupported(facts, action.text);
    return isRight ? null : 'publishes without a quorum';
  }
  if (facts.rejected >= LIMIT) return 'an attempt too many';
  const { reason } = record.decision;
  const { memory } = supervision;
  const isBack = ['attempts_exhausted', 'unsupported'].includes(reason);
  return isBack && isSaid(facts, memory.candidate)
    ? 'sends back what a source says'
    : misjudgedIn(facts, reason, memory);
};

const quorumWorld = (ids: string[]): World<Facts> => {
  return {
    initial: {
      flying: [],
      said: {},
      made: [],
      catalog: '',
      rejected: 0,
      wrong: null,
    },
    moves: ({ world, memory, pending }) => {
      const cause = `supervision:sup_1:${memory.open_action}`;
      const action = pending && { ...pending, cause };
      return [
        ...byExecutor({ world, pending: action, land }),
        ...bySources(world, ids),
        ...byReader(world, memory),
        ...byPeople(world, memory),
      ];
    },
    follow: ({ world, event, result }) => {
      const { spent: rejected, miscounted } = budgetAfter({
        spent: world.rejected,
        event,
        result,
        spends: ['unsupported'],
        restores: [
          'accepted',
          'already_published',
          'resolved',
          'settled',
          'withdrawn',
        ],
      });
      const next = { ...world, rejected };
      return { ...next, wrong: faultOf(next, result) ?? miscounted };
    },
    whenOverdue: grounded,
    broken: ({ world, pending }) => {
      return areTwoAlive(world, pending)
        ? 'two publications alive'
        : world.wrong;
    },
  };
};

export const quorumPublication = (
  ids = ['one', 'two', 'three'],
  edit: Edit = {}
) => {
  const origins = Object.entries(SOURCES).map(([id, { origin }]) => {
    return { observer: observerOf(id), origin };
  });
  return {
    kind: edited('quorum-publication', edit),
    config: {
      subject: 'fact:1',
      origins,
      minimum: MINIMUM,
      limit: LIMIT,
      evidence_within: 1,
      publish_within: 1,
      roles: {
        author: bind('a'),
        reviewer: bind('r'),
        source: Object.keys(SOURCES).flatMap((id) => {
          return bind(id, 'service');
        }),
        reader: bind('m', 'service'),
        publisher: bind('x', 'agent'),
        provisioner: bind('p'),
      },
    },
    world: quorumWorld(ids),
    slack: 1,
  };
};
