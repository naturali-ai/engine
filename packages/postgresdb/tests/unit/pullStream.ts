import { createInterface } from 'node:readline';

type PullLine = { error?: string; errorDetail?: { message?: string } };

/**
 * A pull reports a failed layer as an error line and still ends the stream
 * normally; testcontainers 12.2 ignores the line, so the cause surfaces only as
 * "No such image" at container create.
 */
export const readPullStream = async (args: {
  stream: NodeJS.ReadableStream;
  image: string;
}) => {
  const lines = createInterface({ input: args.stream, crlfDelay: Infinity });

  for await (const raw of lines) {
    let line: PullLine;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    const message = line.errorDetail?.message ?? line.error;
    if (message) {
      throw new Error(`Pulling ${args.image} failed: ${message}`);
    }
  }
};
