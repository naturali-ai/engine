/**
 * Starts a scheduler as `server.ts` does, for the sweep it runs at once. The
 * clock is fake only meanwhile: that sweep reads `now`, and no interval elapses.
 */
export const sweepAtStart = (args: { start: () => void; now: Date }) => {
  jest.useFakeTimers({ now: args.now });
  try {
    args.start();
  } finally {
    jest.useRealTimers();
  }
};
