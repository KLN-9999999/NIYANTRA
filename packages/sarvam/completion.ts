import { z } from 'zod';
import { check, connectFailure, Failure, rejection, sanitized, type Operation } from './runtime';
import type { Reply } from './transport';

export const tokenUsage = z.object({
  prompt_tokens: z.int().nonnegative(),
  completion_tokens: z.int().nonnegative(),
});

export function recordTokens(op: Operation, usage: z.infer<typeof tokenUsage> | null | undefined) {
  if (usage) {
    op.usage.inputTokens = usage.prompt_tokens;
    op.usage.outputTokens = usage.completion_tokens;
  }
}

export function encode(value: unknown, limit: number): string {
  try {
    const body = JSON.stringify(value);
    check(Buffer.byteLength(body) <= limit, 'limit');
    return body;
  } catch (error) {
    throw sanitized(error, 'input');
  }
}

async function* decode(op: Operation, reply: Reply, maxBytes: number) {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  for await (const chunk of reply) {
    op.guard();
    if (!chunk.byteLength) continue;
    size += chunk.byteLength;
    check(size <= maxBytes, 'limit');
    op.deadline(20_000); // Idle between response bytes.
    const text = utf8.decode(chunk, { stream: true });
    if (text) yield text;
  }
  const last = utf8.decode();
  if (last) yield last;
}

export async function post<T>(
  op: Operation,
  body: string,
  accept: 'text/event-stream' | 'application/json',
  receive: (chunks: AsyncIterable<string>) => Promise<T>,
): Promise<T> {
  let connected = false;
  let reply: Reply;
  try {
    reply = await op.transport.post({
      body, signal: op.signal, headers: { ...op.headers, 'content-type': 'application/json', accept },
      connected() {
        connected = true;
        op.deadline(45_000); // Allow model processing before the first byte.
      },
    });
  } catch (error) {
    throw connected ? new Failure('network') : connectFailure(error);
  }
  const destroy = () => reply.destroy();
  op.signal.addEventListener('abort', destroy, { once: true });
  try {
    op.guard();
    if (reply.statusCode !== 200) {
      throw rejection(reply.statusCode, reply.headers['retry-after'], op.now());
    }
    check(reply.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === accept);
    const maxBytes = accept === 'text/event-stream' ? 2 * 1024 * 1024 : 256 * 1024;
    check(Number(reply.headers['content-length'] ?? 0) <= maxBytes, 'limit');
    return await receive(decode(op, reply, maxBytes));
  } finally {
    op.signal.removeEventListener('abort', destroy);
    destroy();
  }
}

// Split only after decoding. CRLF can itself span two transport chunks, and a
// single SSE event can contain several data fields joined by a newline.
export async function* events(chunks: AsyncIterable<string>) {
  const maxEvent = 128 * 1024;
  let pending = '';
  let data = '';
  let afterCR = false;
  for await (let chunk of chunks) {
    if (afterCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
    afterCR = chunk.endsWith('\r');
    const lines = chunk.split(/\r\n|[\r\n]/);
    lines[0] = pending + lines[0];
    pending = lines.pop()!;
    check(pending.length <= maxEvent, 'limit');
    for (const line of lines) {
      if (!line) {
        if (data) yield data.slice(0, -1);
        data = '';
      } else if (line.startsWith('data:')) {
        data += line.slice(line[5] === ' ' ? 6 : 5) + '\n';
        check(data.length <= maxEvent, 'limit');
      } else if (/^event:\s*error\s*$/.test(line)) {
        throw new Failure('provider');
      }
    }
  }
  // Some servers close directly after the terminal line without a blank line.
  if (pending === '' && data === '[DONE]\n' || !data && /^data: ?\[DONE\]$/.test(pending)) {
    yield '[DONE]';
  }
}
