import type { JsonObject, JsonValue, Memory } from 'src/index';

import { bind } from '../fixtures/kinds';
import { sent } from '../fixtures/supervision';
import { before } from './canonical';
import { areTwoAlive, byExecutor, type Flying, grounded } from './flight';
import { type Move, NOW, type World } from './model';
import { type Edit, edited } from './samples';

/** What the desk holds. */
type Desk = { content_ready: boolean; approval: string; suspended: boolean };

type Post = Flying & {
  desk: Desk;
  /** What the desk last told the supervision. */
  told: Desk | null;
  approval_required: boolean;
  publish_at: string;
  isStated: boolean;
  /** How many times it went out. */
  posts: number;
  /** Actions that landed, and that their source has not told yet. */
  landed: { desk: string; channel: string };
  wrong: string | null;
};

const WINDOW = 2;

const land = (post: Post, { response, cause }: JsonObject): Post => {
  const { landed, desk } = post;
  if (response === 'publish') {
    const channel = String(cause);
    return { ...post, posts: post.posts + 1, landed: { ...landed, channel } };
  }
  const made =
    response === 'produce' ? { content_ready: true } : { approval: 'granted' };
  const next = { ...landed, desk: String(cause) };
  return { ...post, desk: { ...desk, ...made }, landed: next };
};

export type Turn = 'rejects' | 'suspends';

const byClient = (post: Post, turns: Turn[]): Move<Post>[] => {
  const { desk } = post;
  const { suspended, approval } = desk;
  const rejects = turns.includes('rejects') && approval === 'pending';
  const suspends = {
    label: suspended ? 'the campaign resumes' : 'the campaign is suspended',
    world: { ...post, desk: { ...desk, suspended: !suspended } },
  };
  return [
    ...(turns.includes('suspends') ? [suspends] : []),
    ...(rejects
      ? [
          {
            label: 'the client rejects it',
            world: { ...post, desk: { ...desk, approval: 'rejected' } },
          },
        ]
      : []),
  ];
};

/**
 * A source speaks when it has news, or when the supervision lost what it said.
 */
const bySources = (post: Post, { state }: Memory): Move<Post>[] => {
  const { desk, told, landed, posts, isStated } = post;
  const { approval_required, publish_at } = post;
  const isLost = state === 'blind';
  const hasNews = JSON.stringify(told) !== JSON.stringify(desk);
  const terms = {
    label: 'the desk states the terms',
    world: { ...post, isStated: true },
    observes: {
      stream_id: 'terms',
      name: 'desk.terms',
      value: { publish_at, approval_required },
    },
  };
  const standing = {
    label: 'the desk tells how it stands',
    world: { ...post, told: desk, landed: { ...landed, desk: '' } },
    observes: {
      stream_id: 'desk',
      name: 'desk.standing',
      value: desk,
      causation: landed.desk || null,
    },
  };
  const channel = {
    label: 'the channel tells what is out',
    world: { ...post, landed: { ...landed, channel: '' } },
    observes: {
      stream_id: 'channel',
      name: 'channel.post',
      value: { status: posts > 0 ? 'published' : 'scheduled' },
      causation: landed.channel || null,
    },
  };
  return [
    ...(isStated ? [] : [terms]),
    ...(isLost || hasNews || landed.desk !== '' ? [standing] : []),
    ...(isLost || landed.channel !== '' ? [channel] : []),
  ];
};

/** Whether what was asked for is so, as a person who looks finds it. */
const isDone = ({ desk, posts }: Post, response: JsonValue): boolean => {
  if (response === 'publish') return posts > 0;
  return response === 'produce'
    ? desk.content_ready
    : desk.approval === 'granted';
};

const byOwner = (post: Post, { state, response }: Memory): Move<Post>[] => {
  const note = 'n';
  if (state === 'review') {
    return [{ label: 'resolves', sends: sent('resolve', { note }, 'r') }];
  }
  if (state !== 'review_action') return [];
  const outcome = isDone(post, response) ? 'done' : 'cancelled';
  return [
    {
      label: `settles as ${outcome}`,
      world: { ...post, landed: { desk: '', channel: '' } },
      sends: sent('settle', { outcome, note }, 'r'),
    },
  ];
};

/** What is wrong with asking for it to go out. */
const mispublishedIn = (post: Post, isApproved: boolean): string | null => {
  if (post.posts > 0) return 'publishes twice';
  if (!post.told?.content_ready || !isApproved) {
    return 'publishes what is not ready';
  }
  const isEarly = before(post.publish_at, WINDOW) > NOW;
  return isEarly ? 'publishes too early' : null;
};

/** What is wrong with the action, given what was told. */
const misdoneIn = (post: Post, { response }: JsonObject): string | null => {
  const { told, approval_required, publish_at } = post;
  if (!told || told.suspended) return 'works on a suspended campaign';
  if (publish_at < NOW) return 'acts after its time';
  const isApproved = !approval_required || told.approval === 'granted';
  if (response === 'publish') return mispublishedIn(post, isApproved);
  const isMade = response === 'produce' ? told.content_ready : isApproved;
  return isMade ? 'asks for what is there' : null;
};

const publicationWorld = (args: {
  desk: Desk;
  turns: Turn[];
  due: number;
  approval_required: boolean;
}): World<Post> => {
  const { desk, turns, due, approval_required } = args;
  return {
    initial: {
      flying: [],
      desk,
      told: null,
      approval_required,
      publish_at: before(NOW, -due),
      isStated: false,
      posts: 0,
      landed: { desk: '', channel: '' },
      wrong: null,
    },
    moves: ({ world, memory, pending }) => {
      const cause = `supervision:sup_1:${memory.open_action}`;
      const action = pending && { ...pending, cause };
      return [
        ...byExecutor({ world, pending: action, land }),
        ...byClient(world, turns),
        ...bySources(world, memory),
        ...byOwner(world, memory),
      ];
    },
    follow: ({ world, result: { action, record, supervision } }) => {
      const { response } = supervision.memory;
      const isUndone =
        record.decision.reason === 'confirmed' && !isDone(world, response);
      const wrong = isUndone
        ? 'confirms what is not done'
        : action && misdoneIn(world, action);
      return { ...world, wrong };
    },
    whenOverdue: grounded,
    broken: ({ world, pending }) => {
      if (world.posts > 1) return 'publishes twice';
      return areTwoAlive(world, pending) ? 'two actions alive' : world.wrong;
    },
  };
};

export const publication = (
  args: {
    desk?: Partial<Desk>;
    turns?: Turn[];
    due: number;
    approval_required?: boolean;
  },
  edit: Edit = {}
) => {
  const { turns = [], due, approval_required = true } = args;
  const ages = { '/inputs/1/max_age': 2, '/inputs/2/max_age': 3 };
  const desk = {
    content_ready: false,
    approval: 'pending',
    suspended: false,
    ...args.desk,
  };
  return {
    kind: edited('publication', { ...edit, set: { ...ages, ...edit.set } }),
    config: {
      subject: 'post:1',
      risk_horizon: 1,
      publish_window: WINDOW,
      max_silence: 1,
      produce_within: 2,
      approve_within: 1,
      publish_within: 1,
      roles: {
        owner: bind('r'),
        desk: bind('m', 'service'),
        channel: bind('m', 'service'),
        publisher: bind('x', 'agent'),
        provisioner: bind('p'),
      },
    },
    world: publicationWorld({ desk, turns, due, approval_required }),
    slack: 1,
  };
};
