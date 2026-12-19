import type { Context } from 'hono';
import { AppError } from '../errors.ts';

/**
 * Reads the raw request body, refusing it once it passes `maxBytes`, so a
 * route can set its own limit below the app-wide one.
 */
export async function readBodyBytes(c: Context, maxBytes: number): Promise<Buffer> {
  // The same words as the app-wide body limit, which the deploy guide quotes.
  const tooLarge = () => new AppError('validation', 'The request body is too large');
  const declared = Number(c.req.header('content-length') ?? NaN);
  if (declared > maxBytes) throw tooLarge();
  const body = c.req.raw.body;
  if (!body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) throw tooLarge();
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}
