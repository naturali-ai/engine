import { readWorkAuthority } from './actorAuthority';
import { resumedAuthority } from './authorityNarrowing';
import { isPlainObject } from './plainObject';
import { storedAuthority, type WorkAuthority } from './workAuthority';

/**
 * Who resumed a dispatch, as its queue item states it. `unreadable` is someone
 * whose limits are not known, kept apart from `none` so that the two are never
 * taken for each other.
 */
export type Resumer =
  | { kind: 'none' }
  | { kind: 'held'; authority: object }
  | { kind: 'unreadable' };

export const NO_RESUMER: Resumer = { kind: 'none' };

/** Reads a stored resumer: only one that is absent, or says so, is `none`. */
export const readResumer = (value: unknown): Resumer => {
  if (value === undefined) return NO_RESUMER;
  if (!isPlainObject(value)) return { kind: 'unreadable' };
  if (value.kind === 'none') return NO_RESUMER;
  return value.kind === 'held' && isPlainObject(value.authority)
    ? { kind: 'held', authority: value.authority }
    : { kind: 'unreadable' };
};

/**
 * The resumer to store for a resume `authority` asked for; a resume nobody
 * requested has none. Its grant and caps are what narrow, so its `tool_context`
 * is left out.
 */
export const storedResumer = async (args: {
  authority: WorkAuthority | null;
  projectId: number;
}): Promise<Resumer> => {
  if (!args.authority) return NO_RESUMER;
  const authority = await storedAuthority({
    authority: { ...args.authority, toolContext: null },
    projectId: args.projectId,
  });
  return authority ? { kind: 'held', authority } : { kind: 'unreadable' };
};

/**
 * The authority a dispatch runs under: the task's own, held to whoever resumed
 * it. None when that resumer does not read.
 */
export const dispatchAuthority = async (args: {
  stored: object | null;
  resumer: Resumer;
}): Promise<WorkAuthority | null> => {
  const stored = await readWorkAuthority(args.stored);
  if (args.resumer.kind === 'none') return stored;
  if (args.resumer.kind === 'unreadable') return null;
  const resumer = await readWorkAuthority(args.resumer.authority);
  return resumer && resumedAuthority({ stored, resumer });
};
