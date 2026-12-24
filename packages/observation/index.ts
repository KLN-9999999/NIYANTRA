import { setTimeout as delay } from 'node:timers/promises'
import type { Observation } from '../contracts'
import type { DesktopPort } from '../automation/native'

// A foreground event invalidates an in-flight read. A slow heartbeat covers providers
// that miss accessibility events. Neither path continuously sends images to the cloud.
export class DesktopObservationService {
  private timer?: NodeJS.Timeout
  private pending?: Promise<Observation | null>
  private version = 0
  private interval = 500
  private active = false
  private last = ''

  constructor(
    private readonly port: DesktopPort,
    private readonly lease: string,
    private readonly signal: AbortSignal,
    private readonly change: (value: Observation | null) => void,
  ) {
    signal.addEventListener('abort', () => this.stop(), { once: true })
  }

  start() {
    this.active = true
    this.schedule(500)
  }

  private schedule(ms: number) {
    clearTimeout(this.timer)
    if (!this.active || this.signal.aborted) return
    this.timer = setTimeout(() => {
      void this.read().catch(() => {
        if (this.active) this.change(null)
      }).finally(() => this.schedule(this.interval))
    }, ms)
  }

  invalidate() {
    this.version++
    this.pending = undefined
    this.last = ''
    this.interval = 500
    if (this.active) {
      this.change(null)
      this.schedule(120)
    }
  }

  stop() {
    this.active = false
    this.invalidate()
    clearTimeout(this.timer)
  }

  async read(fresh = false): Promise<Observation | null> {
    this.signal.throwIfAborted()
    if (!this.active) throw new Error('Observation stopped.')
    if (this.pending && !fresh) return this.pending
    const version = ++this.version
    this.pending = this.port.observe(this.lease).then(value => {
      this.signal.throwIfAborted()
      if (version !== this.version || !this.active) return null
      const key = JSON.stringify(value)
      this.interval = key === this.last ? Math.min(this.interval * 2, 4000) : 500
      this.last = key
      this.change(value)
      return value
    }).finally(() => { if (version === this.version) this.pending = undefined })
    return this.pending
  }

  async until(test: (state: Observation) => boolean, budget = 5000) {
    const deadline = performance.now() + budget
    do {
      const state = await this.read(true)
      if (state && test(state)) return state
      await delay(140, undefined, { signal: this.signal })
    } while (performance.now() < deadline)
    throw new Error('The expected window or control did not appear. Check the active application.')
  }

  async representative(target: string) {
    const deadline = performance.now() + 4000
    do {
      this.signal.throwIfAborted()
      const image = await this.port.frame(this.lease, target)
      this.signal.throwIfAborted()
      if (image) return image
      await delay(100, undefined, { signal: this.signal })
    } while (performance.now() < deadline)
    throw new Error('Windows did not supply a usable frame for this window.')
  }
}
