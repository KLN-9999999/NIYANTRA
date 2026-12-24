import { z } from 'zod';
import { check, Failure, sanitized, type Operation, type Runtime } from './runtime';
import { stream, type Peer } from './socket';

export type SpeechEvent =
  | { type: 'start' | 'end' }
  | { type: 'partial' | 'final'; text: string; index: number; language?: string };

export interface ListenRequest {
  language: string;
  codemix: boolean;
  signal: AbortSignal;
  onEvent(event: SpeechEvent): void;
  onError(error: Error): void;
}

export interface Microphone {
  write(pcm: Buffer): void;
  close(): void;
}

const language = z.enum([
  'auto', 'en-IN', 'hi-IN', 'bn-IN', 'kn-IN', 'ml-IN', 'mr-IN', 'or-IN', 'pa-IN', 'ta-IN',
  'te-IN', 'gu-IN', 'as-IN', 'ur-IN', 'ne-IN', 'kok-IN', 'ks-IN', 'sd-IN', 'sa-IN',
  'sat-IN', 'mni-IN', 'brx-IN', 'mai-IN', 'doi-IN',
]);
const requestId = z.string().min(1).max(256);
const utterance = z.int().min(0).max(8191);
const packet = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('session.begin'), request_id: requestId,
    config: z.object({
      model: z.literal('saaras:v4'), encoding: z.literal('linear16'), sample_rate: z.literal(16000),
      stream_type: z.literal('fast'), turn_detection: z.literal('vad'), language_code: language,
      mode: z.enum(['codemix', 'transcribe']),
    }).partial().optional(),
  }),
  z.object({ event: z.enum(['vad.speech_start', 'vad.speech_end']), utterance_idx: utterance }),
  z.object({
    event: z.enum(['transcript.partial', 'transcript.final']), utterance_idx: utterance,
    text: z.string().max(16 * 1024), language: language.optional(),
  }),
  z.object({ event: z.literal('pong') }),
  z.object({
    event: z.literal('session.end'), request_id: requestId,
    audio_duration_s: z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/).transform(Number)])
      .pipe(z.number().min(0).max(1800)).optional(),
  }),
  z.object({ event: z.literal('error'), status_code: z.int().min(400).max(599).optional() }),
]);

function microphone(op: Operation, peer: Peer): Microphone {
  let bytes = 0;
  let nextPing = op.now() + 15_000;
  op.usage.audioSeconds = 0;
  return {
    write(pcm) {
      if (peer.closed) return;
      try {
        check(Buffer.isBuffer(pcm) && pcm.length > 0 && pcm.length % 2 === 0, 'input');
        check(pcm.length <= 16_000 && bytes + pcm.length <= 1800 * 32_000, 'limit');
        peer.send({ event: 'audio_input', audio: pcm.toString('base64') });
        bytes += pcm.length;
        op.usage.audioSeconds = bytes / 32_000;
        // Silence produces no transcripts. A pong distinguishes it from a
        // dead connection without keeping an abandoned microphone alive.
        if (op.now() >= nextPing) {
          peer.send({ event: 'ping' });
          nextPing = op.now() + 15_000;
        }
      } catch (error) {
        peer.finish(sanitized(error, 'network'));
      }
    },
    close() {
      if (peer.closed) return;
      try {
        peer.send({ event: 'end' });
      } catch { /* Already disconnected. */ }
      peer.finish();
    },
  };
}

export async function listen(runtime: Runtime, request: ListenRequest): Promise<Microphone> {
  const { signal, codemix } = request;
  check(!signal.aborted, 'cancelled');
  check(language.safeParse(request.language).success && typeof codemix === 'boolean', 'input');
  const mode = codemix ? 'codemix' : 'transcribe';
  const params = new URLSearchParams({
    model: 'saaras:v4', language_code: request.language, mode, stream_type: 'fast',
    endpointing: 'vad', encoding: 'linear16', sample_rate: '16000',
  });
  const url = `wss://api.sarvam.ai/speech-to-text-realtime/ws?${params}`;
  return new Promise((resolve, reject) => {
    let sessionId: string | undefined;
    const turns = new Map<number, 'start' | 'end' | 'final'>();

    // Readiness and the lifetime of the listening session are distinct.
    // Nothing is sent until the server confirms the negotiated configuration.
    void runtime.run('saaras:v4', signal, op => stream(op, url, {
      maxPayload: 128 * 1024,
      idleMs: 45_000,
      message(peer, value) {
        const item = packet.parse(value);
        if (item.event === 'error') throw new Failure('provider', item.status_code);
        if (item.event === 'session.begin') {
          check(!sessionId);
          check(!item.config?.mode || item.config.mode === mode);
          check(!item.config?.language_code || item.config.language_code === request.language);
          sessionId = item.request_id;
          resolve(microphone(op, peer));
          return;
        }
        check(sessionId);
        if (item.event === 'pong') return;
        if (item.event === 'session.end') {
          check(item.request_id === sessionId);
          if (item.audio_duration_s !== undefined) op.usage.audioSeconds = item.audio_duration_s;
          throw new Failure('session_ended');
        }
        const index = item.utterance_idx;
        const state = turns.get(index);
        if (state === 'final') return;
        if ('text' in item) {
          const type = item.event === 'transcript.final' ? 'final' : 'partial';
          if (type === 'final') turns.set(index, 'final');
          request.onEvent({ type, text: item.text, index, ...(item.language && { language: item.language }) });
        } else {
          const type = item.event === 'vad.speech_start' ? 'start' : 'end';
          if (state === type || state === 'end') return;
          turns.set(index, type);
          request.onEvent({ type });
        }
      },
    })).catch(error => {
      if (!sessionId) reject(sanitized(error));
      else if (!signal.aborted) {
        try { request.onError(sanitized(error)); } catch { /* The session is already closed. */ }
      }
    });
  });
}
