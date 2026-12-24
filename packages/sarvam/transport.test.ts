import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { Sarvam, type SpeechEvent, type Usage } from './index';
import { chat } from './chat';
import { perceive } from './vision';
import { listen } from './listen';
import { speak } from './speak';
import { Runtime } from './runtime';
import type { Clock, Post, Reply, Socket, Transport } from './transport';

class ManualClock implements Clock {
  ms = 0;
  timers = new Map<() => void, number>();
  now() { return this.ms; }
  random() { return 0; }
  after(ms: number, fn: () => void) {
    const fire = () => fn();
    this.timers.set(fire, this.ms + ms);
    return () => this.timers.delete(fire);
  }
  advance(ms: number) {
    this.ms += ms;
    for (const [fn, due] of this.timers) {
      if (due <= this.ms && this.timers.delete(fn)) fn();
    }
  }
}

class WireSocket extends EventEmitter implements Socket {
  bufferedAmount = 0;
  closed = false;
  sent: unknown[] = [];
  constructor(readonly url: string, readonly headers: Record<string, string>) { super(); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(data: unknown) { this.emit('message', Buffer.from(JSON.stringify(data)), false); }
  close() { this.closed = true; }
  terminate() { this.closed = true; }
}

function wire(text: string, statusCode = 200, override: Reply['headers'] = {}): Reply {
  const bytes = Buffer.from(text);
  let closed = false;
  return {
    statusCode, headers: { 'content-type': 'text/event-stream', ...override },
    destroy() { closed = true; },
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < bytes.length && !closed; i += 3) yield bytes.subarray(i, i + 3);
    },
  };
}

function fixture(...replies: Reply[]) {
  const time = new ManualClock();
  const usage: Usage[] = [];
  const posts: Post[] = [];
  const sockets: WireSocket[] = [];
  const transport: Transport = {
    async post(options) {
      posts.push(options);
      options.connected();
      return replies.shift() ?? assert.fail('Unexpected HTTP attempt');
    },
    socket(url, headers) {
      const socket = new WireSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
  };
  const runtime = new Runtime('fixture', row => usage.push(row), transport, time);
  return { runtime, usage, time, posts, sockets, transport };
}

const signal = () => new AbortController().signal;
const line = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`;
const done = 'data: [DONE]\n\n';
const choice = (delta: object, finish_reason: string | null = null) =>
  line({ choices: [{ index: 0, delta, finish_reason }] });
const request = {
  messages: [{ role: 'user', content: 'test' }],
  tools: [{ type: 'function', function: {
    name: 'open_app',
    parameters: { type: 'object', properties: { app: { type: 'string' } }, required: ['app'], additionalProperties: false },
  } }],
  signal: signal(),
};

test('public entry point hides credentials and never starts an aborted request', async () => {
  assert.throws(() => new Sarvam('a\r\nb'), /input/);
  const client = new Sarvam('fixture');
  assert.doesNotMatch(JSON.stringify(client), /fixture/);
  await assert.rejects(client.chat({ ...request, signal: AbortSignal.abort('private') }), { name: 'AbortError' });
});

test('V2 SSE accepts split UTF-8, assembles one complete tool call and handles usage-only events', async () => {
  const body = ': keepalive\r\n\r\n' + choice({ reasoning_content: 'hidden' }) + choice({ content: 'नमस्ते' }) +
    choice({ tool_calls: [{ index: 0, id: 'call01', type: 'function', function: { name: 'open_app', arguments: '{"app":' } }] }) +
    choice({ tool_calls: [{ index: 0, function: { arguments: '"paint"}' } }] }, 'tool_calls') +
    line({ choices: [], usage: { prompt_tokens: 25, completion_tokens: 10 } }) + done;
  const { runtime, posts, usage, time } = fixture(wire(body));
  const visible: string[] = [];
  const reply = await chat(runtime, { ...request, onText: text => visible.push(text) });
  const post = posts[0]!;
  assert.equal(post.headers['api-subscription-key'], 'fixture');
  assert.doesNotMatch(post.body, /fixture/);
  const payload = JSON.parse(post.body);
  assert.equal(payload.model, 'sarvam-105b');
  assert.equal(payload.parallel_tool_calls, false);
  assert.equal(payload.tool_choice, 'auto');
  assert.equal(payload.stream, true);
  assert.equal(payload.stream_options.include_usage, true);
  assert.deepEqual(visible, ['नमस्ते']);
  assert.deepEqual(reply.call, { name: 'open_app', id: 'call01', arguments: { app: 'paint' } });
  assert.deepEqual(usage, [{ model: 'sarvam-105b', durationMs: 0, inputTokens: 25, outputTokens: 10 }]);
  assert.equal(time.timers.size, 0);
});

test('premature close, length, malformed, unregistered and multiple calls never return a proposal', async () => {
  const call = { index: 0, id: 'a', function: { name: 'open_app', arguments: '{"app":"paint"}' } };
  for (const body of [
    choice({ tool_calls: [call] }, 'tool_calls'),
    choice({ tool_calls: [call] }, 'length') + done,
    choice({ tool_calls: [call] }, 'stop') + done,
    choice({ tool_calls: [call, call] }, 'tool_calls') + done,
    choice({ tool_calls: [call] }) + choice({ tool_calls: [{ ...call, id: 'b' }] }, 'tool_calls') + done,
    choice({ tool_calls: [{ ...call, index: 1 }] }, 'tool_calls') + done,
    choice({ tool_calls: [{ ...call, function: { name: 'other', arguments: '{}' } }] }, 'tool_calls') + done,
    ...['{', '[]', '{}', '{"app":1}'].map(args =>
      choice({ tool_calls: [{ ...call, function: { name: 'open_app', arguments: args } }] }, 'tool_calls') + done),
    'data: invalid\n\n' + done,
  ]) {
    const { runtime, posts } = fixture(wire(body));
    await assert.rejects(chat(runtime, request), /protocol/);
    assert.equal(posts.length, 1);
  }
});

test('abort inside onText prevents later deltas, results and retries', async () => {
  const controller = new AbortController();
  const { runtime, posts } = fixture(wire(choice({ content: 'first' }) + choice({ content: 'late' }, 'stop') + done));
  const seen: string[] = [];
  await assert.rejects(chat(runtime, {
    ...request, signal: controller.signal,
    onText(text) { seen.push(text); controller.abort('private'); },
  }), { name: 'AbortError' });
  assert.deepEqual(seen, ['first']);
  assert.equal(posts.length, 1);
});

test('redirects, credentials, quota and oversized requests are not retried or echoed', async () => {
  for (const code of [302, 400, 401, 402, 403, 404, 413]) {
    const { runtime, posts } = fixture(wire('private details', code));
    await assert.rejects(chat(runtime, request), { status: code, message: `Sarvam: provider (${code})` });
    assert.equal(posts.length, 1);
  }
});

test('Retry-After and exponential backoff are respected, with at most three attempts', async () => {
  const { runtime, posts, time } = fixture(wire('', 429, { 'retry-after': '2' }), wire('', 503), wire('', 502));
  const pending = chat(runtime, request);
  await turn();
  time.advance(1999);
  await turn();
  assert.equal(posts.length, 1);
  time.advance(1);
  await turn();
  assert.equal(posts.length, 2);
  time.advance(500);
  await assert.rejects(pending, { status: 502 });
  assert.equal(posts.length, 3);
  assert.equal(time.timers.size, 0);
});

test('cancellation interrupts a scheduled rate-limit retry', async () => {
  const controller = new AbortController();
  const { runtime, time, posts } = fixture(wire('', 429, { 'retry-after': '2' }));
  const pending = chat(runtime, { ...request, signal: controller.signal });
  await turn();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(posts.length, 1);
  assert.equal(time.timers.size, 0);
});

test('Gemma receives only an inline JPEG and rejects out-of-bounds rectangles and excessive encoded sizes', async () => {
  const input = { jpeg: Buffer.from([255, 216, 255, 217]), question: 'read this', signal: signal() };
  const screen = (bounds: number[]) => ({ summary: 'Window', controls: [{ name: 'Save', role: 'button', bounds }], warnings: [] });
  const response = (bounds: number[]) => wire(JSON.stringify({
    model: 'gemma4', usage: { prompt_tokens: 80, completion_tokens: 19 },
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(screen(bounds)) } }],
  }), 200, { 'content-type': 'application/json' });
  const rect = [.1, .2, .8, .2];
  const { runtime, posts, usage } = fixture(response(rect), response([.9, 0, .8, .2]));
  assert.deepEqual(await perceive(runtime, input), screen(rect));
  const payload = JSON.parse(posts[0]!.body);
  assert.equal(payload.model, 'gemma4');
  assert.equal(payload.response_format.type, 'json_schema');
  assert.equal(payload.response_format.json_schema.strict, true);
  assert.equal(payload.messages[1].content[1].image_url.url, `data:image/jpeg;base64,${input.jpeg.toString('base64')}`);
  assert.equal(usage[0]!.inputTokens, 80);
  await assert.rejects(perceive(runtime, input), /protocol/);
  const jpeg = Buffer.alloc(7_864_317); // base64 just fits; the full JSON body does not
  jpeg.writeUInt16BE(0xffd8);
  jpeg.writeUInt16BE(0xffd9, jpeg.length - 2);
  await assert.rejects(perceive(runtime, { ...input, jpeg }), /limit/);
  assert.equal(posts.length, 2);
});

const begin = { event: 'session.begin', request_id: 'session1', config: { turn_detection: 'vad', sample_rate: 16000 } };
const listening = { language: 'auto', codemix: true, signal: signal(), onEvent() {}, onError() {} };

test('Saaras validates session, forwards revised transcripts, commits each final once and drops late frames', async () => {
  const { runtime, sockets, usage } = fixture();
  const events: SpeechEvent[] = [];
  const connected = listen(runtime, { ...listening, onEvent: event => events.push(event) });
  const socket = sockets[0]!;
  assert.deepEqual(socket.headers, { 'api-subscription-key': 'fixture' });
  assert.doesNotMatch(socket.url, /fixture/);
  const url = new URL(socket.url);
  assert.equal(url.origin + url.pathname, 'wss://api.sarvam.ai/speech-to-text-realtime/ws');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    model: 'saaras:v4', language_code: 'auto', mode: 'codemix', stream_type: 'fast',
    endpointing: 'vad', encoding: 'linear16', sample_rate: '16000',
  });
  socket.emit('open');
  socket.receive(begin);
  const mic = await connected;
  const pcm = Buffer.alloc(640);
  mic.write(pcm);
  assert.deepEqual(socket.sent, [{ event: 'audio_input', audio: pcm.toString('base64') }]);
  socket.receive({ event: 'vad.speech_start', utterance_idx: 1 });
  socket.receive({ event: 'transcript.partial', utterance_idx: 1, text: 'Open' });
  socket.receive({ event: 'vad.speech_end', utterance_idx: 1 });
  const final = { event: 'transcript.final', utterance_idx: 1, text: 'Open Paint', language: 'en-IN' };
  socket.receive(final);
  socket.receive(final);
  mic.close();
  socket.receive({ ...final, utterance_idx: 2 });
  mic.write(pcm);
  await turn();
  assert.deepEqual(events, [
    { type: 'start' }, { type: 'partial', index: 1, text: 'Open' }, { type: 'end' },
    { type: 'final', index: 1, text: 'Open Paint', language: 'en-IN' },
  ]);
  assert.equal(socket.sent.length, 2);
  assert.equal(socket.closed, true);
  assert.equal(usage[0]!.audioSeconds, .02);
});

test('Saaras rejects a bad negotiation and closes on backpressure without replaying captured audio', async () => {
  const { runtime, sockets } = fixture();
  const bad = listen(runtime, listening);
  sockets[0]!.emit('open');
  sockets[0]!.receive({ ...begin, config: { sample_rate: 8000 } });
  await assert.rejects(bad, /protocol/);
  const errors: Error[] = [];
  const connected = listen(runtime, { ...listening, onError: error => errors.push(error) });
  const socket = sockets[1]!;
  socket.emit('open');
  socket.receive(begin);
  const mic = await connected;
  socket.bufferedAmount = 100_000;
  mic.write(Buffer.alloc(640));
  socket.emit('error', new Error('private'));
  await turn();
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /limit/);
  assert.equal(socket.sent.length, 0);
  assert.equal(socket.closed, true);
  assert.equal(sockets.length, 2);
});

const speech = { text: 'Hello', language: 'en-IN', speaker: 'shubh_enhi_ads', pace: 1, signal: signal(), onAudio() {} };
const audio = { type: 'audio', data: { content_type: 'audio/pcm', audio: Buffer.alloc(480).toString('base64') } };
const final = { type: 'event', data: { event_type: 'final' } };

test('Bulbul config, text and flush precede PCM; abort closes the socket without accepting late audio', async () => {
  const { runtime, sockets } = fixture();
  const controller = new AbortController();
  const chunks: Buffer[] = [];
  const playing = speak(runtime, { ...speech, signal: controller.signal, onAudio: pcm => chunks.push(pcm) });
  const socket = sockets[0]!;
  assert.equal(socket.url, 'wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v4-flash&send_completion_event=true');
  assert.deepEqual(socket.headers, { 'api-subscription-key': 'fixture' });
  socket.emit('open');
  assert.deepEqual(socket.sent, [
    { type: 'config', data: {
      language_code: 'en-IN', speaker: speech.speaker, pace: 1, output_audio_codec: 'linear16', speech_sample_rate: '24000',
    } },
    { type: 'text', data: { text: speech.text } }, { type: 'flush' },
  ]);
  socket.receive(audio);
  controller.abort();
  socket.receive(audio);
  socket.receive(final);
  await assert.rejects(playing, { name: 'AbortError' });
  assert.equal(socket.closed, true);
  assert.deepEqual(chunks, [Buffer.alloc(480)]);
});

test('Bulbul splits long text at code points and waits for final; invalid PCM never reaches playback', async () => {
  const { runtime, sockets, usage } = fixture();
  const prefix = 'a'.repeat(2499) + '👍';
  const playing = speak(runtime, { ...speech, text: prefix + 'b' });
  const socket = sockets[0]!;
  socket.emit('open');
  assert.deepEqual(socket.sent.slice(1), [
    { type: 'text', data: { text: prefix } }, { type: 'text', data: { text: 'b' } }, { type: 'flush' },
  ]);
  socket.receive(audio);
  assert.equal(socket.closed, false);
  socket.receive(final);
  await playing;
  assert.equal(usage[0]!.audioSeconds, .01);
  for (const data of [{ ...audio.data, audio: '%%%=' }, { ...audio.data, audio: 'AQ==' }, { ...audio.data, content_type: 'audio/mpeg' }]) {
    let played = false;
    const next = speak(runtime, { ...speech, onAudio() { played = true; } });
    const fresh = sockets.at(-1)!;
    fresh.emit('open');
    fresh.receive({ type: 'audio', data });
    await assert.rejects(next, /protocol/);
    assert.equal(played, false);
  }
});

test('handshake and first-response deadlines close sockets and release concurrency permits', async () => {
  const { runtime, sockets, time } = fixture();
  for (const opened of [false, true]) {
    const pending = listen(runtime, listening);
    const socket = sockets.at(-1)!;
    if (opened) socket.emit('open');
    await assert.rejects(listen(runtime, listening), /busy/);
    time.advance(opened ? 20_000 : 10_000);
    await assert.rejects(pending, { name: 'TimeoutError' });
    assert.equal(socket.closed, true);
    assert.equal(time.timers.size, 0);
  }
});
