import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { observation, type App, type Observation, type Preferences } from '../contracts'

const event = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['takeover', 'emergency', 'focus']), lease: z.uuid() }),
  z.strictObject({ kind: z.literal('audio'), pcm: z.string().max(64_000) }),
  z.strictObject({ kind: z.literal('micLost') }),
])
export type NativeEvent = z.infer<typeof event> | { kind: 'offline' }

export interface DesktopPort {
  arm(lease: string, prefs: Preferences): Promise<void>
  pause(): Promise<void>
  stop(): Promise<void>
  check(lease: string): Promise<void>
  observe(lease: string): Promise<Observation | null>
  launch(lease: string, app: App): Promise<void>
  focus(lease: string, app: App): Promise<void>
  newNote(lease: string): Promise<Observation>
  writeNote(lease: string, target: string, text: string): Promise<void>
  verifyNote(lease: string, target: string, text: string): Promise<boolean>
  press(lease: string, target: string, key: string): Promise<void>
  frame(lease: string, target: string): Promise<Buffer | null>
  endFrames(lease: string): Promise<void>
}

const reasons: Record<string, string> = {
  revoked: 'Control was released. Review the desktop before resuming.',
  target_changed: 'The active window changed. No further input was sent.',
  not_permitted: 'This action is outside the approved application scope.',
  dialog_present: 'Dismiss the dialog in the target app, then try again.',
  fresh_editor_required: 'I could not prove this was a new blank Notepad document. No text was written.',
  editor_missing: 'I could not identify a single editable document.',
  ambiguous_window: 'Keep one visible window of the requested application open and try again.',
  key_missing: 'Use Standard mode in Calculator, then retry.',
  monitor_unavailable: 'Windows input monitoring is unavailable. Control is disabled.',
  desktop_unavailable: 'The interactive Windows desktop is not available.',
  input_busy: 'Release the mouse buttons and modifier keys before resuming.',
  input_uncertain: 'Windows did not accept all input. Inspect the result before retrying.',
  launch_failed: 'Windows could not open the requested application.',
  desktop_busy: 'A Windows accessibility provider stopped responding.',
}

type Pending = { accept(value: unknown): void; fail(error: Error): void }

export class WindowsHost implements DesktopPort {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, Pending>()
  private serial = 0
  private closed = false
  onEvent: (message: NativeEvent) => void = () => {}

  constructor(path: string) {
    this.child = spawn(path, [], {
      windowsHide: true,
      stdio: 'pipe',
      env: {
        SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
        USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA,
        APPDATA: process.env.APPDATA, ProgramFiles: process.env.ProgramFiles,
      },
    })
    this.child.stderr.resume() // Never forward helper output into logs or a renderer.
    this.child.once('error', () => this.close())
    this.child.once('exit', () => this.close())
    this.child.stdin.once('error', () => this.close())
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on('line', line => {
      try {
        if (line.length > 3_000_000) throw new Error()
        const message = JSON.parse(line)
        if ('kind' in message) return this.onEvent(event.parse(message))
        const job = this.pending.get(message.id)
        if (!job) return
        this.pending.delete(message.id)
        if (message.error) {
          const reason = Object.hasOwn(reasons, message.error) ? reasons[message.error] : 'Windows could not complete the operation.'
          job.fail(new Error(reason))
        } else job.accept(message.value)
      } catch {
        this.close()
      }
    })
  }

  private send<T>(op: string, schema: z.ZodType<T>, data: object = {}, timeout = 6_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The Windows helper is offline. Restart Niyantra.'))
    const id = ++this.serial
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // An uncertain action must not be left running after a transport timeout.
        this.pending.delete(id)
        this.close()
        reject(new Error('The Windows helper timed out. Automation stopped.'))
      }, timeout)
      this.pending.set(id, {
        accept: value => {
          clearTimeout(timer)
          const result = schema.safeParse(value)
          if (result.success) resolve(result.data)
          else { reject(new Error('Invalid Windows helper response.')); this.close() }
        },
        fail: error => { clearTimeout(timer); reject(error) },
      })
      this.child.stdin.write(JSON.stringify({ id, op, data }) + '\n')
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const job of this.pending.values()) job.fail(new Error('Windows helper disconnected.'))
    this.pending.clear()
    this.child.stdin.end()
    if (!this.child.killed) this.child.kill()
    this.onEvent({ kind: 'offline' })
  }

  private async command(op: string, data?: object) { await this.send(op, z.literal(true), data) }
  hello() { return this.send('hello', z.strictObject({ protocol: z.literal(1), configured: z.boolean() }), {}, 15_000) }
  configure(owner: string) { return this.send('configure', z.boolean(), { owner }, 300_000) }
  forget() { return this.command('forget') }
  credential() { return this.send('credential', z.string().min(1).max(2560)) }
  devices() { return this.send('microphones', z.array(z.string().max(256)).max(129)) }
  micStart(index: number) { return this.command('micStart', { index }) }
  micStop() { return this.command('micStop') }
  silence() { return this.command('silence') }
  play(pcm: Buffer) { return this.command('play', { pcm: pcm.toString('base64') }) }
  arm(lease: string, prefs: Preferences) {
    if (!prefs.inspect) throw new Error('Grant accessibility access before starting a task.')
    return this.command('arm', { lease, apps: prefs.allow, control: prefs.control, capture: prefs.cloud && prefs.images })
  }
  pause() { return this.command('pause') }
  stop() { return this.command('stop') }
  check(lease: string) { return this.command('check', { lease }) }
  observe(lease: string) { return this.send('observe', observation.nullable(), { lease }) }
  launch(lease: string, app: App) { return this.command('launch', { lease, app }) }
  focus(lease: string, app: App) { return this.command('focus', { lease, app }) }
  endFrames(lease: string) { return this.command('endFrames', { lease }) }
  newNote(lease: string) { return this.send('newNote', observation, { lease }, 12_000) }
  writeNote(lease: string, target: string, text: string) { return this.command('writeNote', { lease, target, text }) }
  verifyNote(lease: string, target: string, text: string) {
    return this.send('verifyNote', z.boolean(), { lease, target, text })
  }
  press(lease: string, target: string, key: string) { return this.command('press', { lease, target, key }) }
  async frame(lease: string, target: string) {
    const jpeg = await this.send('frame', z.string().max(2_800_000).nullable(), { lease, target })
    return jpeg ? Buffer.from(jpeg, 'base64') : null
  }
}
