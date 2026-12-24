import { z } from 'zod';
import { encode, events, post, recordTokens, tokenUsage } from './completion';
import { check, Failure, sanitized, type Operation, type Runtime } from './runtime';

export interface ChatRequest {
  messages: Record<string, unknown>[];
  tools: Record<string, unknown>[];
  signal: AbortSignal;
  onText?: (delta: string) => void;
}

export interface ChatResult {
  text: string;
  call?: { id: string; name: string; arguments: unknown };
}

const name = z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/);
const id = z.string().regex(/^[!-~]{1,256}$/);
const text = z.string().max(64 * 1024);
const object = z.record(z.string(), z.unknown());
const historyCall = z.object({
  id, type: z.literal('function'), function: z.object({ name, arguments: text }),
});
const input = z.object({
  messages: z.array(z.union([
    z.object({ role: z.enum(['system', 'developer', 'user']), content: text }),
    z.object({
      role: z.literal('user'),
      content: z.array(z.object({ type: z.literal('text'), text })).min(1).max(16),
    }),
    z.object({
      role: z.literal('assistant'), content: text.nullish(), tool_calls: z.array(historyCall).max(1).nullish(),
    }).refine(m => m.content != null || m.tool_calls?.length === 1),
    z.object({ role: z.literal('tool'), content: text, tool_call_id: id }),
  ])).min(1).max(128),
  tools: z.array(z.object({
    type: z.literal('function'),
    function: z.object({
      name, description: z.string().max(4096).nullish(), parameters: object.nullish(), strict: z.boolean().optional(),
    }),
  })).max(64),
});

function prepare(request: ChatRequest) {
  try {
    const { messages, tools } = input.parse(request);
    const body = encode({
      model: 'sarvam-105b', messages, tools, tool_choice: 'auto', parallel_tool_calls: false,
      max_tokens: 4096, stream: true, stream_options: { include_usage: true },
    }, 512 * 1024);
    // Only compile schemas supplied by the trusted registry, never the model.
    const validators = new Map<string, z.ZodType>();
    for (const { function: fn } of tools) {
      check(!validators.has(fn.name), 'input');
      validators.set(fn.name, fn.parameters ? z.fromJSONSchema(fn.parameters) : object);
    }
    const previous = new Set<string>();
    for (const message of messages) {
      if (message.role === 'tool') previous.add(message.tool_call_id);
      if (message.role === 'assistant') {
        for (const call of message.tool_calls ?? []) previous.add(call.id);
      }
    }
    return { body, validators, previous };
  } catch (error) {
    throw sanitized(error, 'input');
  }
}

const part = z.object({
  index: z.literal(0),
  id: id.nullish(),
  type: z.literal('function').nullish(),
  function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
});
const chunk = z.object({
  error: z.never().optional(),
  id: id.optional(),
  model: z.literal('sarvam-105b').optional(),
  usage: tokenUsage.nullish(),
  choices: z.array(z.object({
    index: z.literal(0),
    finish_reason: z.enum(['stop', 'tool_calls']).nullish(),
    delta: z.object({
      role: z.literal('assistant').nullish(),
      content: z.string().nullish(),
      refusal: z.null().optional(),
      function_call: z.null().optional(),
      tool_calls: z.array(part).max(1).nullish(),
    }).nullish(),
  })).max(1),
});

async function readChat(
  op: Operation,
  chunks: AsyncIterable<string>,
  { validators, previous }: ReturnType<typeof prepare>,
  onText: ChatRequest['onText'],
): Promise<ChatResult> {
  let content = '';
  let responseId: string | undefined;
  let pending: { id: string; name: string; args: string } | undefined;
  let finished = false;
  let usageOnly = false;
  for await (const data of events(chunks)) {
    op.guard();
    if (data === '[DONE]') {
      check(finished);
      if (!pending) {
        check(content.trim().length > 0);
        return { text: content };
      }
      const { id, name, args } = pending;
      const validator = validators.get(name);
      check(id && !previous.has(id) && validator);
      const value: unknown = JSON.parse(args);
      check(value !== null && typeof value === 'object' && !Array.isArray(value));
      check(validator.safeParse(value).success);
      return { text: content, call: { id, name, arguments: value } };
    }

    const item = chunk.parse(JSON.parse(data));
    if (item.id) {
      check(!responseId || responseId === item.id);
      responseId = item.id;
    }
    recordTokens(op, item.usage);
    const choice = item.choices[0];
    if (!choice) {
      check(finished && item.usage && !usageOnly);
      usageOnly = true;
      continue;
    }
    const { delta, finish_reason } = choice;
    check(!finished && (delta || finish_reason));
    const call = delta?.tool_calls?.[0];
    if (call) {
      pending ??= { id: '', name: '', args: '' };
      if (call.id) {
        check(!pending.id || pending.id === call.id);
        pending.id = call.id;
      }
      if (call.function?.name) {
        check(!pending.args);
        pending.name += call.function.name;
      }
      pending.args += call.function?.arguments ?? '';
      check(pending.name.length <= 64 && pending.args.length <= 32 * 1024, 'limit');
    }
    if (delta?.content) {
      content += delta.content;
      check(content.length <= 64 * 1024, 'limit');
      onText?.(delta.content); // Never forward reasoning_content or tool deltas.
      op.guard();
    }
    if (finish_reason) {
      check(finish_reason === (pending ? 'tool_calls' : 'stop'));
      finished = true;
    }
  }
  throw new Failure('protocol'); // EOF is not [DONE].
}

export async function chat(runtime: Runtime, request: ChatRequest): Promise<ChatResult> {
  check(!request.signal.aborted, 'cancelled');
  const prepared = prepare(request);
  return runtime.run('sarvam-105b', request.signal, op =>
    post(op, prepared.body, 'text/event-stream', chunks => readChat(op, chunks, prepared, request.onText)));
}
