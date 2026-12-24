import { z } from 'zod'

export const apps = ['notepad', 'calculator', 'paint'] as const
export type App = typeof apps[number]
export const appNames: Record<App, string> = { notepad: 'Notepad', calculator: 'Calculator', paint: 'Paint' }
export const languages = {
  auto: 'Detect automatically', 'en-IN': 'English', 'hi-IN': 'Hindi', 'te-IN': 'Telugu',
  'ta-IN': 'Tamil', 'kn-IN': 'Kannada', 'ml-IN': 'Malayalam', 'mr-IN': 'Marathi',
  'bn-IN': 'Bengali', 'gu-IN': 'Gujarati', 'pa-IN': 'Punjabi',
} as const

export const preferences = z.strictObject({
  inspect: z.boolean().default(false),
  control: z.boolean().default(false),
  allow: z.array(z.enum(apps)).max(apps.length).default([...apps]),
  browser: z.enum(['off', 'msedge', 'chrome']).default('off'),
  cloud: z.boolean().default(false),
  images: z.boolean().default(false),
  microphone: z.boolean().default(false),
  micIndex: z.int().min(-1).max(128).default(-1),
  language: z.enum(Object.keys(languages) as (keyof typeof languages)[]).default('auto'),
  codemix: z.boolean().default(false),
  speak: z.boolean().default(false),
  speaker: z.string().regex(/^[a-z0-9_]{2,80}$/).default('shubh_enhi_ads'),
  pace: z.number().min(0.5).max(2).default(1),
  overlay: z.boolean().default(true),
  corner: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right']).default('top-right'),
  rememberText: z.boolean().default(false),
  retentionDays: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90)]).default(7),
})
export type Preferences = z.infer<typeof preferences>

export const box = z.strictObject({ x: z.int(), y: z.int(), width: z.int().positive(), height: z.int().positive() })
export type Box = z.infer<typeof box>
export const observation = z.strictObject({
  app: z.enum(apps),
  target: z.string().regex(/^\d+-\d+$/),
  bounds: box,
  controls: z.array(z.strictObject({
    id: z.string().max(80), name: z.string().max(80), role: z.enum(['document', 'button']),
    enabled: z.boolean(), bounds: box,
  })).max(48),
  display: z.string().max(128).nullable(),
})
export type Observation = z.infer<typeof observation>

export const phases = [
  'IDLE', 'UNDERSTANDING', 'OBSERVING', 'PLANNING', 'EXECUTING', 'VERIFYING',
  'RECOVERING', 'WAITING_FOR_APPROVAL', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED',
] as const
export type Phase = typeof phases[number]
export function running(phase: Phase) {
  return phase !== 'IDLE' && phase !== 'COMPLETED' && phase !== 'FAILED' && phase !== 'CANCELLED'
}
export interface Activity {
  at: number
  message: string
  phase: Phase
  level: 'step' | 'verified' | 'warning' | 'approval'
  duration?: number
}
export interface Session {
  id: string
  started: number
  ended: number | null
  title: string
  phase: Phase
  activities: Activity[]
}
export interface TaskState {
  id: string | null
  phase: Phase
  goal: string
  reply: string
  status: string
  app: App | null
  observedAt: number | null
  targetBox: Box | null
  activities: Activity[]
  capturing: boolean
}
export interface VoiceState {
  input: 'IDLE' | 'CONNECTING' | 'LISTENING' | 'TRANSCRIBING'
  partial: string
  speaking: boolean
  error: string
}
export interface DesktopState {
  native: boolean
  configured: boolean
  preferences: Preferences
  task: TaskState
  voice: VoiceState
  problem: string
}
export interface Annotation {
  status: string
  phase: Phase
  box: Box | null
  corner: Preferences['corner']
  capturing: boolean
}

const simple = [
  'snapshot', 'pause', 'resume', 'stop', 'reset', 'listen', 'mute', 'silence',
  'devices', 'configure', 'forget', 'clear', 'export',
] as const
export const request = z.union([
  z.strictObject({ type: z.enum(simple) }),
  z.strictObject({ type: z.literal('submit'), text: z.string().trim().min(1).max(3000) }),
  z.strictObject({ type: z.literal('settings'), value: preferences }),
  z.strictObject({ type: z.literal('history'), query: z.string().max(120), offset: z.int().min(0).max(1_000_000) }),
  z.strictObject({ type: z.literal('delete'), id: z.uuid() }),
])
export type Request = z.infer<typeof request>
export type Result<T extends Request> = T['type'] extends 'history' ? Session[] :
  T['type'] extends 'devices' ? string[] : DesktopState

export interface Bridge {
  request<T extends Request>(message: T): Promise<Result<T>>
  onState(callback: (state: DesktopState) => void): () => void
}
