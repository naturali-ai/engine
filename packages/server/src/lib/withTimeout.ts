/** Bounds the wait and not the work, whose late answer nobody reads. */
export const withTimeout = async <T>(args: {
  promise: Promise<T>;
  ms: number;
  label: string;
  cause?: string;
}): Promise<T> => {
  const { promise, ms, label, cause } = args;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`, { cause }));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    // A timer left behind keeps the process alive until it fires.
    clearTimeout(timer);
  }
};
