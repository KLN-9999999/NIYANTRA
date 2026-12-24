import { z } from 'zod';
import { check, Failure, type Runtime } from './runtime';
import { stream } from './socket';

export interface SpeakRequest {
  text: string;
  language: string;
  speaker: string;
  pace: number;
  signal: AbortSignal;
  onAudio(pcm: Buffer): void;
}

const url = 'wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v4-flash&send_completion_event=true';
const input = z.object({
  text: z.string().max(10_000).refine(value => value.trim().length > 0),
  language: z.enum(['bn-IN', 'en-IN', 'gu-IN', 'hi-IN', 'kn-IN', 'ml-IN', 'mr-IN', 'od-IN', 'pa-IN', 'ta-IN', 'te-IN']),
  // V4 persona IDs, not V3 speaker names. Sarvam owns the changing voice catalog.
  speaker: z.string().max(80).regex(/^[a-z0-9]+_[a-z]{2,4}_[a-z0-9]+(?:_[a-z0-9]+)*$/),
  pace: z.number().min(0.5).max(2),
});
const packet = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('audio'),
    data: z.object({ content_type: z.literal('audio/pcm'), audio: z.string().min(1) }),
  }),
  z.object({ type: z.literal('event'), data: z.object({ event_type: z.literal('final') }) }),
  z.object({ type: z.literal('error'), data: z.object({ code: z.int().min(400).max(599).optional() }) }),
]);

export async function speak(runtime: Runtime, request: SpeakRequest): Promise<void> {
  check(!request.signal.aborted, 'cancelled');
  const parsed = input.safeParse(request);
  check(parsed.success, 'input');
  const { text, language, speaker, pace } = parsed.data;
  let bytes = 0;
  return runtime.run('bulbul:v4-flash', request.signal, op => stream(op, url, {
    maxPayload: 2 * 1024 * 1024,
    idleMs: 20_000,
    open(peer) {
      peer.send({
        type: 'config',
        data: { language_code: language, speaker, pace, output_audio_codec: 'linear16', speech_sample_rate: '24000' },
      });
      const characters = Array.from(text); // Do not split a surrogate pair.
      for (let i = 0; i < characters.length; i += 2500) {
        peer.send({ type: 'text', data: { text: characters.slice(i, i + 2500).join('') } });
      }
      peer.send({ type: 'flush' });
    },
    message(peer, value) {
      const item = packet.parse(value);
      if (item.type === 'error') throw new Failure('provider', item.data.code);
      if (item.type === 'event') {
        check(bytes > 0);
        peer.finish(); // Generation finished; local playback may still be queued.
        return;
      }
      const pcm = Buffer.from(item.data.audio, 'base64');
      // Buffer.from alone silently ignores invalid base64 and truncated input.
      check(pcm.length > 0 && pcm.length % 2 === 0 && pcm.toString('base64') === item.data.audio);
      bytes += pcm.length;
      check(bytes <= 600 * 48_000, 'limit');
      op.usage.audioSeconds = bytes / 48_000;
      request.onAudio(pcm);
    },
  }));
}
