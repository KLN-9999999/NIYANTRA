import { setTimeout as delay } from 'node:timers/promises'
import type { WindowsHost } from '../automation/native'
import { languages, type Preferences, type VoiceState } from '../contracts'
import type { Sarvam, SpeechEvent } from '../sarvam'

type Audio = Pick<WindowsHost, 'micStart' | 'micStop' | 'play' | 'silence'>
type Recognition = Awaited<ReturnType<Sarvam['listen']>>
type VoiceProvider = Pick<Sarvam, 'listen' | 'speak'>
interface Callbacks {
  changed(): void
  speechStart(): void
  instruction(text: string): void
  stop(): void
  pause(): void
}
const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\p{M} ]/gu, '').trim()

export class VoiceSession {
  state: VoiceState = { input: 'IDLE', partial: '', speaking: false, error: '' }
  private input?: AbortController
  private output?: AbortController
  private socket?: Recognition
  private detected = 'en-IN'
  private lastFinal = -1
  private lastSpoken = ''
  private echoUntil = 0

  constructor(
    private readonly audio: Audio,
    private readonly provider: () => Promise<VoiceProvider>,
    private readonly callbacks: Callbacks,
  ) {}

  private change(patch: Partial<VoiceState>) {
    this.state = { ...this.state, ...patch }
    this.callbacks.changed()
  }

  async listen(prefs: Preferences) {
    if (this.input) return
    if (!prefs.microphone || !prefs.cloud || !prefs.inspect) throw new Error('Enable cloud, microphone and accessibility access first.')
    const controller = new AbortController()
    this.input = controller
    const { signal } = controller
    this.lastFinal = -1
    this.change({ input: 'CONNECTING', error: '', partial: '' })
    try {
      const client = await this.provider()
      signal.throwIfAborted()
      const socket = await client.listen({
        language: prefs.language, codemix: prefs.codemix, signal,
        onEvent: event => { if (!signal.aborted) this.transcript(event) },
        onError: () => { if (!signal.aborted) this.lost() },
      })
      if (signal.aborted) { socket.close(); return }
      this.socket = socket
      await this.audio.micStart(prefs.micIndex)
      if (!signal.aborted) this.change({ input: 'LISTENING' })
    } catch {
      if (!signal.aborted) this.lost()
    }
  }

  pcm(encoded: string) {
    if (!this.input || !this.socket) return
    try { this.socket.write(Buffer.from(encoded, 'base64')) }
    catch { this.lost() }
  }

  private transcript(event: SpeechEvent) {
    if (event.type === 'start') {
      this.silence()
      this.callbacks.speechStart()
      this.change({ input: 'TRANSCRIBING', partial: '' })
      return
    }
    if (event.type !== 'partial' && event.type !== 'final') return
    if (event.index <= this.lastFinal) return
    const text = event.text.trim()
    const command = normalize(text)
    if (/^(stop|cancel|stop now|रुको|रुक जाओ|बंद करो)$/.test(command)) {
      this.callbacks.stop()
      return
    }
    if (event.type === 'partial') {
      if (this.state.input !== 'TRANSCRIBING') {
        this.silence()
        this.callbacks.speechStart()
      }
      this.change({ input: 'TRANSCRIBING', partial: text.slice(0, 3000) })
      return
    }
    this.lastFinal = event.index
    this.change({ input: 'LISTENING', partial: '' })
    if (event.language && Object.hasOwn(languages, event.language)) this.detected = event.language
    if (!text || (performance.now() < this.echoUntil && this.lastSpoken.includes(command))) return
    if (text.length > 3000) { this.change({ error: 'Please use a shorter instruction.' }); return }
    if (/^(pause|pause now|ठहरो)$/.test(command)) this.callbacks.pause()
    else this.callbacks.instruction(text)
  }

  lost() {
    if (!this.input) return
    this.stopListening()
    this.change({ error: 'Listening stopped. Check the microphone, connection and Sarvam access, then reconnect.' })
  }

  stopListening() {
    if (!this.input) return
    this.input.abort()
    this.input = undefined
    this.socket?.close()
    this.socket = undefined
    void this.audio.micStop().catch(() => {})
    this.change({ input: 'IDLE', partial: '' })
  }

  silence() {
    if (!this.output) return
    this.output.abort()
    this.output = undefined
    void this.audio.silence().catch(() => {})
    this.change({ speaking: false })
  }

  async speak(text: string, prefs: Preferences) {
    if (!prefs.speak || !prefs.cloud || this.state.input === 'TRANSCRIBING') return
    this.silence()
    const controller = new AbortController()
    this.output = controller
    const { signal } = controller
    this.change({ speaking: true })
    this.lastSpoken = normalize(text)
    let playbackEnd = performance.now()
    try {
      const client = await this.provider()
      signal.throwIfAborted()
      await client.speak({
        text, language: prefs.language === 'auto' ? this.detected : prefs.language,
        speaker: prefs.speaker, pace: prefs.pace, signal,
        onAudio: data => {
          if (signal.aborted) return
          playbackEnd = Math.max(playbackEnd, performance.now()) + data.length / 48
          this.echoUntil = playbackEnd + 1200
          for (let i = 0; i < data.length; i += 24_000) {
            void this.audio.play(data.subarray(i, i + 24_000)).catch(() => {
              if (signal.aborted) return
              this.silence()
              this.change({ error: 'Audio playback stopped. Check the output device.' })
            })
          }
        },
      })
      await delay(Math.max(0, playbackEnd - performance.now()) + 150, undefined, { signal })
      if (!signal.aborted) this.silence()
    } catch {
      if (!signal.aborted) {
        this.silence()
        this.change({ error: 'Speech output is unavailable. Check the voice and language in Settings.' })
      }
    }
  }

  stop() { this.stopListening(); this.silence() }
}
