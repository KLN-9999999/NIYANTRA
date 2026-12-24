import { setTimeout as delay } from 'node:timers/promises'
import { appNames, type App, type Box, type Observation, type Phase, type Preferences } from '../contracts'
import type { Proposal } from '../policy'
import type { DesktopObservationService } from '../observation'
import type { Sarvam } from '../sarvam'
import type { DesktopPort } from './native'
import type { BrowserAutomationService } from './browser'

export interface Execution {
  lease: string
  prefs: Preferences
  signal: AbortSignal
  port: DesktopPort
  screen: DesktopObservationService
  browser: Pick<BrowserAutomationService, 'search'>
  ai: Pick<Sarvam, 'perceive'> | null
  step(phase: Phase, message: string): void
  annotate(box: Box | null): void
  capture(active: boolean): void
}

export interface Evidence {
  // Only the application-authored summary is journaled by default.
  summary: string
  detail?: string
}

const keyMap = { '+': 'plusButton', '-': 'minusButton', '*': 'multiplyButton' } as const

export function calculation({ left, right, operator }: Extract<Proposal, { name: 'calculate' }>['args']) {
  const digits = (value: number) => [...String(value)].map(digit => `num${digit}Button`)
  return {
    keys: ['clearButton', ...digits(left), keyMap[operator], ...digits(right), 'equalButton'],
    result: operator === '+' ? left + right : operator === '-' ? left - right : left * right,
  }
}

function matchesResult(display: string | null, expected: number) {
  const value = display?.replaceAll('−', '-').replace(/[,\s\u00a0]/g, '').match(/-?\d+$/)?.[0]
  return value !== undefined && value === String(expected) && !/[.]\d+/.test(display!)
}

export class DesktopAutomationEngine {
  async execute(action: Proposal, ctx: Execution): Promise<Evidence> {
    const { signal, lease, port, screen, step, annotate } = ctx
    const check = async () => {
      signal.throwIfAborted()
      await port.check(lease)
      signal.throwIfAborted()
    }
    const launch = async (app: App) => {
      step('EXECUTING', `Opening ${appNames[app]}`)
      await check()
      await port.launch(lease, app)
      step('VERIFYING', 'Checking the foreground window')
      return screen.until(state => state.app === app)
    }
    const existing = async (app: App) => {
      const current = await screen.read(true)
      if (current?.app === app) return current
      if (!ctx.prefs.control) throw new Error(`Bring ${appNames[app]} to the foreground first.`)
      step('EXECUTING', `Finding the open ${appNames[app]} window`)
      await check()
      await port.focus(lease, app)
      return screen.until(state => state.app === app)
    }
    const unchanged = async (initial: Observation) => {
      const state = await screen.read(true)
      if (!state || state.target !== initial.target || JSON.stringify(state.bounds) !== JSON.stringify(initial.bounds))
        throw new Error('The target changed. The previous observation is no longer valid.')
      return state
    }
    switch (action.name) {
      case 'open_app': {
        const state = await launch(action.args.app)
        return { summary: `${appNames[state.app]} is in the foreground.` }
      }
      case 'create_note': {
        step('EXECUTING', 'Opening a new Notepad document')
        await check()
        const state = await port.newNote(lease)
        const editor = state.controls.find(c => c.id === 'editor' && c.enabled)
        if (!editor || state.app !== 'notepad') throw new Error('No editable blank document was identified.')
        step('EXECUTING', 'Entering the approved text')
        annotate(editor.bounds)
        await delay(350, undefined, { signal })
        await unchanged(state)
        await check()
        await port.writeNote(lease, state.target, action.args.text)
        step('VERIFYING', 'Reading the document back')
        for (let i = 0; i < 5; i++) {
          signal.throwIfAborted()
          if (await port.verifyNote(lease, state.target, action.args.text))
            return { summary: 'Notepad text matched exactly. The draft is unsaved.' }
          await delay(150, undefined, { signal })
        }
        throw new Error('Notepad did not return the exact text. Check the draft; it will not be typed again.')
      }
      case 'calculate': {
        const { keys, result } = calculation(action.args)
        await launch('calculator')
        const state = await screen.until(s => s.app === 'calculator' && !!s.display &&
          keys.every(id => s.controls.some(c => c.id === id && c.enabled)))
        step('EXECUTING', 'Entering the expression in Calculator')
        for (const key of keys) {
          const button = state.controls.find(c => c.id === key)!
          annotate(button.bounds)
          await delay(125, undefined, { signal })
          await check()
          await port.press(lease, state.target, key)
        }
        step('VERIFYING', 'Comparing the display with an independent calculation')
        await screen.until(s => s.target === state.target && matchesResult(s.display, result), 2500)
        return { summary: 'Calculator result verified.', detail: `${action.args.left} ${action.args.operator} ${action.args.right} = ${result}` }
      }
      case 'search_web': {
        if (ctx.prefs.browser === 'off') throw new Error('Browser search is disabled.')
        step('EXECUTING', 'Opening a dedicated search window')
        const titles = await ctx.browser.search(ctx.prefs.browser, action.args.query, signal, check)
        step('VERIFYING', 'Checking the query and visible results')
        if (!titles.length) throw new Error('No results could be verified.')
        return { summary: 'Search results are visible in the browser.', detail: titles.join('\n') }
      }
      case 'highlight': {
        const state = await existing(action.args.app)
        const label = action.args.label.toLowerCase()
        const matches = state.controls.filter(c => c.name.toLowerCase() === label || c.id.toLowerCase() === label)
        if (matches.length !== 1) throw new Error('A unique visible control could not be identified.')
        step('EXECUTING', 'Highlighting the control without clicking')
        annotate(matches[0].bounds)
        await delay(4000, undefined, { signal })
        const after = await unchanged(state)
        if (!after.controls.some(c => c.id === matches[0].id && c.name === matches[0].name))
          throw new Error('That control moved or disappeared.')
        return { summary: 'The control was highlighted. Nothing was clicked.' }
      }
      case 'inspect_app': {
        if (!ctx.ai || !ctx.prefs.images || !ctx.prefs.cloud) throw new Error('Vision access is disabled.')
        const state = await existing(action.args.app)
        step('OBSERVING', 'Selecting a frame from the approved window')
        ctx.capture(true)
        let image: Buffer
        try {
          image = await screen.representative(state.target)
          await unchanged(state)
        } finally {
          await port.endFrames(lease)
          ctx.capture(false)
        }
        await check()
        step('OBSERVING', 'Inspecting one window image with Gemma 4')
        const view = await ctx.ai.perceive({ jpeg: image, question: action.args.question, signal })
        await unchanged(state)
        return { summary: `Inspected a snapshot of ${appNames[state.app]}.`, detail: [view.summary, ...view.warnings].join('\n') }
      }
    }
  }
}
