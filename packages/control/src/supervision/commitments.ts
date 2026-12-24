import { commit } from '../digest';
import type { Observation, Sender } from './types';

/** All that an observation says, and its place in the stream. */
export type ObservationBody = Omit<
  Observation,
  | 'observer'
  | 'observer_commitment'
  | 'redacted'
  | 'value_commitment'
  | 'withdrawn_by'
> & {
  /** The observation it withdraws. */
  withdraws: string | null;
};

/** The `value_commitment` of an observation. */
export const digestObservation = (args: {
  body: ObservationBody;
  salt: Uint8Array;
}): string => {
  return commit({ value: args.body, salt: args.salt });
};

/** Who it is. Its nature stays beside, in the clear. */
export const commitPrincipal = (args: {
  principal: Observation['observer'] | Sender;
  salt: Uint8Array;
}): string => {
  const { kind: _kind, ...who } = args.principal;
  return commit({ value: who, salt: args.salt });
};
