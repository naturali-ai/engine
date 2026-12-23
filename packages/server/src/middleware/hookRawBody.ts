import type { Context } from '../Context';
import { DomainError } from '../errors';

type Next = () => Promise<void>;

const MIB = 1024 * 1024;

/** A messaging provider batches messages: Meta's largest delivery is 3 MB. */
const maxBodyMib = (path: string): number => {
  return path.startsWith('/hooks/channels/') ? 4 : 1;
};

/**
 * For public inbound hook paths (`/hooks/*`), takes ownership of the raw request
 * body so the endpoint can verify the HMAC signature over the exact bytes the
 * caller signed. Disables the JSON body parser for these paths (the endpoint
 * parses the raw body itself, giving precise control over the invalid-JSON
 * response), and enforces the size cap. Non-hook paths pass through
 * untouched to the normal body parser.
 */
export const hookRawBodyMiddleware = async (ctx: Context, next: Next) => {
  if (!ctx.path.startsWith('/hooks/')) {
    return next();
  }

  ctx.disableBodyParser = true;

  const limitMib = maxBodyMib(ctx.path);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of ctx.req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limitMib * MIB) {
      throw new DomainError(
        'HOOK_PAYLOAD_TOO_LARGE',
        `Inbound hook body exceeds the ${limitMib} MiB limit.`
      );
    }
    chunks.push(chunk);
  }

  ctx.hookRawBytes = Buffer.concat(chunks);
  ctx.hookRawBody = ctx.hookRawBytes.toString('utf8');
  return next();
};
