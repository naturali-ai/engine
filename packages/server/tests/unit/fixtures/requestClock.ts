/**
 * Runs `action` as if it had been stamped in the previous calendar month, the
 * late request of a window that has turned over. Only `Date` is faked.
 */
export const stampedLastMonth = async <T>(
  action: () => Promise<T>
): Promise<T> => {
  const now = new Date();
  jest.useFakeTimers({
    now: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
  try {
    return await action();
  } finally {
    jest.useRealTimers();
  }
};
