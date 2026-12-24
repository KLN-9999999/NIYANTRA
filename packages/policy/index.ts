import { z } from 'zod'
import { apps, appNames, type Preferences } from '../contracts'

const operand = z.int().min(0).max(9999)
const clean = (max: number) => z.string().min(1).max(max).regex(/^[^\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/u)
const specs = {
  open_app: {
    description: 'Launch Notepad, Calculator or Paint and check the active window. For a draft use create_note directly.',
    args: z.strictObject({ app: z.enum(apps) }),
  },
  create_note: {
    description: 'Open a fresh Notepad document, write plain text, verify and leave it unsaved. Do not open Notepad first.',
    args: z.strictObject({ text: clean(1000) }),
  },
  calculate: {
    description: 'Use Windows Calculator in Standard mode to add, subtract or multiply two integers. Opens Calculator itself.',
    args: z.strictObject({ left: operand, operator: z.enum(['+', '-', '*']), right: operand }),
  },
  search_web: {
    description: 'Search Bing in a dedicated browser. Present the results to the user. No account, link navigation or form actions.',
    args: z.strictObject({ query: clean(250) }),
  },
  inspect_app: {
    description: 'With consent, describe a visible allowed app using a single window image. Only for a visual question.',
    args: z.strictObject({ app: z.enum(apps), question: clean(300) }),
  },
  highlight: {
    description: 'Show the user a uniquely named visible button or editor without clicking. Use an observed name or ID.',
    args: z.strictObject({ app: z.enum(apps), label: clean(80) }),
  },
}

export type ToolName = keyof typeof specs
export type Proposal = {
  [K in ToolName]: { name: K; args: z.infer<typeof specs[K]['args']> }
}[ToolName]
export interface Approval {
  title: string
  detail: string
  allow: string
}

export const tools = Object.entries(specs).map(([name, spec]) => {
  const { $schema: _, ...parameters } = z.toJSONSchema(spec.args, { target: 'draft-7' })
  return { type: 'function', function: { name, description: spec.description, parameters } }
})

export function parseCall(name: string, args: unknown): Proposal {
  if (!Object.hasOwn(specs, name)) throw new Error('That operation is not available.')
  const parsed = specs[name as ToolName].args.safeParse(args)
  if (!parsed.success || Object.values(parsed.data).some(value => typeof value === 'string' && !value.trim()))
    throw new Error('The proposed action did not match its required format.')
  return { name, args: parsed.data } as Proposal
}

export function authorize(action: Proposal, prefs: Preferences): Approval | null {
  if (!prefs.inspect) throw new Error('Enable accessibility inspection in Settings.')
  if (action.name !== 'highlight' && action.name !== 'inspect_app' && !prefs.control)
    throw new Error('Enable desktop control in Settings to run this action.')
  const app = action.name === 'calculate' ? 'calculator' : action.name === 'create_note' ? 'notepad'
    : action.name === 'search_web' ? null : action.args.app
  if (app && !prefs.allow.includes(app)) throw new Error(`${appNames[app]} is excluded in Settings.`)
  switch (action.name) {
    case 'create_note':
      return {
        title: 'Create an unsaved Notepad document?',
        detail: `Niyantra will enter the following text in a new, empty document:\n\n${action.args.text}`,
        allow: 'Create note',
      }
    case 'search_web':
      if (prefs.browser === 'off') throw new Error('Choose a dedicated search browser in Settings.')
      return {
        title: `Search Bing using ${prefs.browser === 'msedge' ? 'Edge' : 'Chrome'}?`,
        detail: `This query will be sent to Bing in a separate browser window:\n\n${action.args.query}`,
        allow: 'Search',
      }
    case 'inspect_app':
      if (!prefs.images || !prefs.cloud) throw new Error('Window images are disabled in Settings.')
      return {
        title: `Share one ${appNames[action.args.app]} window image with Sarvam?`,
        detail: `Visible content, including document text, will leave this PC. Do not share confidential material.\n\nQuestion: ${action.args.question}`,
        allow: 'Share once',
      }
    case 'calculate':
      return {
        title: 'Use Windows Calculator?',
        detail: `This will clear the current calculation and enter ${action.args.left} ${action.args.operator} ${action.args.right}.`,
        allow: 'Calculate',
      }
    case 'highlight':
      if (!prefs.overlay) throw new Error('Enable annotations in Settings to show a control.')
      return null
    case 'open_app': return null
  }
}

// An intentionally small offline grammar. Match a complete instruction, never a substring
// inside a longer request, and pass its arguments through the same schema and policy as AI calls.
export function localPlan(instruction: string): Proposal {
  const text = instruction.trim()
  const open = /^(?:open|launch|start) (notepad|calculator|paint)[.!]?$/i.exec(text)
  if (open) return parseCall('open_app', { app: open[1].toLowerCase() })
  const note = /^(?:open notepad[, ]+(?:create a new document[, ]+)?(?:and )?(?:type|write) |(?:write|type) )(["'`“])([\s\S]+?)(["'`”])(?: (?:in|into) (?:a new )?notepad(?: document)?)?(?:,? and leave it unsaved)?[.!]?$/i.exec(text)
  if (note && (note[1] === note[3] || (note[1] === '“' && note[3] === '”')) && /notepad/i.test(text.replace(note[2], '')))
    return parseCall('create_note', { text: note[2].replaceAll('\r\n', '\n') })
  const draft = /^(?:new note|notepad|create a note):\s*([\s\S]+)$/i.exec(text)
  if (draft) return parseCall('create_note', { text: draft[1].replaceAll('\r\n', '\n') })
  const calc = /^(?:calculate |what is )?(\d{1,4})\s*([+*x×-])\s*(\d{1,4})[?!.]?$/i.exec(text)
  if (calc) return parseCall('calculate', {
    left: Number(calc[1]), operator: /[x×]/i.test(calc[2]) ? '*' : calc[2], right: Number(calc[3]),
  })
  const search = /^search (?:the web )?for (.+)$/i.exec(text)
  if (search) return parseCall('search_web', { query: search[1] })
  throw new Error('Local commands support opening apps, Notepad drafts, simple calculations and web searches. Connect Sarvam for natural-language planning.')
}
