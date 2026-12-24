import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Cloud, KeyRound, Mic, Monitor, ShieldCheck, X } from 'lucide-react'
import { appNames, apps, languages, type DesktopState, type Preferences } from '../../../packages/contracts'

export type Page = 'desktop' | 'sarvam' | 'voice' | 'privacy'
type Props = {
  state: DesktopState
  initial: Page
  pending: boolean
  close(): void
  save(next: Preferences): Promise<void>
}

export function Modal({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} aria-labelledby="panel-title" onClose={close}>
    <header className="panel-top">
      <h1 id="panel-title">{title}</h1>
      <button className="icon-button" aria-label="Close" onClick={close}><X size={19}/></button>
    </header>
    {children}
  </dialog>
}

function Toggle({ label, hint, checked, disabled, update }: {
  label: string; hint?: string; checked: boolean; disabled?: boolean; update(value: boolean): void
}) {
  return <label className="option">
    <span>{label}{hint && <small>{hint}</small>}</span>
    <input type="checkbox" className="switch" checked={checked} disabled={disabled} onChange={e => update(e.target.checked)}/>
  </label>
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method .*?: Error: /, '') : 'The request could not be completed.'
}

const pages = [
  { key: 'desktop', title: 'Desktop', Icon: Monitor }, { key: 'sarvam', title: 'Sarvam AI', Icon: Cloud },
  { key: 'voice', title: 'Voice', Icon: Mic }, { key: 'privacy', title: 'Privacy', Icon: ShieldCheck },
] as const

export function Settings({ state, initial, pending, close, save }: Props) {
  const [page, setPage] = useState<Page>(initial)
  const [draft, setDraft] = useState(state.preferences)
  const [devices, setDevices] = useState<string[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const update = (patch: Partial<Preferences>) => setDraft(previous => ({ ...previous, ...patch }))
  const cloud = (enabled: boolean) => update(enabled ? { cloud: true } :
    { cloud: false, microphone: false, images: false, speak: false })

  useEffect(() => {
    if (page === 'voice' && state.native) {
      void window.niyantra.request({ type: 'devices' }).then(setDevices).catch(() => setError('No audio device list available.'))
    }
  }, [page, state.native])

  async function perform(operation: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await operation() }
    catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }

  return <Modal title={pending ? 'Set up this task' : 'Settings'} close={close}>
    <form className="panel-form" onSubmit={event => { event.preventDefault(); void perform(() => save(draft)) }}>
      <nav className="panel-nav" aria-label="Settings">
        {pages.map(({ key, title, Icon }) => <button key={key} type="button" aria-pressed={key === page}
          onClick={() => { setPage(key); setError('') }}><Icon size={16}/>{title}</button>)}
      </nav>
      <div className="panel-content" key={page}>
        {page === 'desktop' && <>
          <Toggle label="Inspect app controls" hint="Read accessibility information in allowed windows during tasks."
            checked={draft.inspect} update={inspect => update({ inspect, control: inspect && draft.control })}/>
          <Toggle label="Control applications" hint="Launch apps and use controls. Move the mouse or press a key to take over."
            checked={draft.control} disabled={!draft.inspect} update={control => update({ control })}/>
          <fieldset className="app-list">
            <legend>Allowed Windows apps</legend>
            {apps.map(app => <label key={app}><input type="checkbox" checked={draft.allow.includes(app)}
              onChange={e => update({ allow: e.target.checked ? [...draft.allow, app] : draft.allow.filter(a => a !== app) })}/>
              {appNames[app]}</label>)}
          </fieldset>
          <label className="option">Web search
            <select value={draft.browser} onChange={e => update({ browser: e.target.value as Preferences['browser'] })}>
              <option value="off">Off</option><option value="msedge">Microsoft Edge</option><option value="chrome">Google Chrome</option>
            </select>
          </label>
          <p className="hint">Bing searches open in a separate browser window after confirmation.</p>
          <Toggle label="On-screen annotations" checked={draft.overlay} update={overlay => update({ overlay })}/>
          {draft.overlay && <label className="option">Status position
            <select value={draft.corner} onChange={e => update({ corner: e.target.value as Preferences['corner'] })}>
              <option value="top-right">Top right</option><option value="top-left">Top left</option>
              <option value="bottom-right">Bottom right</option><option value="bottom-left">Bottom left</option>
            </select>
          </label>}
        </>}
        {page === 'sarvam' && <>
          <div className="credential">
            <KeyRound size={20}/>
            <div className="flex-1"><strong>{state.configured ? 'API key stored' : 'No API key stored'}</strong>
              <small>Windows Credential Manager</small></div>
            {state.configured && <button type="button" className="quiet-button" disabled={busy}
              onClick={() => void perform(async () => {
                const next = await window.niyantra.request({ type: 'forget' })
                if (!next.configured) cloud(false)
              })}>Remove</button>}
            <button className="secondary" type="button" disabled={busy || !state.native}
              onClick={() => void perform(async () => {
                const next = await window.niyantra.request({ type: 'configure' })
                if (next.configured && !state.configured) cloud(true)
              })}>{state.configured ? 'Replace' : 'Add key'}</button>
          </div>
          <Toggle label="Plan with Sarvam 105B" hint="Send instructions, task results and relevant app metadata to Sarvam AI."
            checked={draft.cloud} disabled={!state.configured} update={cloud}/>
          <Toggle label="Window understanding with Gemma 4"
            hint="Allow image requests. You must approve sharing each selected window image."
            checked={draft.images} disabled={!draft.cloud} update={images => update({ images })}/>
          <p className="notice">Local mode supports opening apps, Notepad drafts, simple calculations and approved web searches. It does not send instructions to Sarvam.</p>
        </>}
        {page === 'voice' && <>
          {(!draft.cloud || !draft.inspect) && <p className="notice">Voice tasks require Sarvam AI and desktop inspection. Set up both before listening.</p>}
          <Toggle label="Microphone access" hint="Saaras V4 processes audio in the cloud only while you are listening."
            disabled={!draft.cloud || !draft.inspect} checked={draft.microphone} update={microphone => update({ microphone })}/>
          <label className="option">Input device
            <select disabled={!draft.microphone} value={draft.micIndex} onChange={e => update({ micIndex: Number(e.target.value) })}>
              <option value={-1}>Windows default</option>
              {devices.map((name, i) => <option key={i} value={i}>{name}</option>)}
            </select>
          </label>
          <label className="option">Language
            <select value={draft.language} onChange={e => update({ language: e.target.value as Preferences['language'] })}>
              {Object.entries(languages).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select>
          </label>
          <Toggle label="Mixed-language transcription" checked={draft.codemix} update={codemix => update({ codemix })}/>
          <Toggle label="Spoken updates" hint="Use Bulbul V4 Flash for approvals and verified results."
            checked={draft.speak} disabled={!draft.cloud} update={speak => update({ speak })}/>
          {draft.speak && <>
            <label className="option">Bulbul speaker ID
              <input className="text-field" required maxLength={80} pattern="[a-z0-9_]{2,80}" value={draft.speaker}
                onChange={e => update({ speaker: e.target.value })}/>
            </label>
            <label className="option">Speed · {draft.pace.toFixed(1)}×
              <input type="range" min=".5" max="2" step=".1" value={draft.pace} onChange={e => update({ pace: Number(e.target.value) })}/>
            </label>
          </>}
        </>}
        {page === 'privacy' && <>
          <Toggle label="Remember task text" hint="Include instructions and final responses in local history and exports. Previously saved text is kept until deleted."
            checked={draft.rememberText} update={rememberText => update({ rememberText })}/>
          <label className="option">Keep task history for
            <select value={draft.retentionDays} onChange={e => update({ retentionDays: Number(e.target.value) as Preferences['retentionDays'] })}>
              {[1, 7, 30, 90].map(days => <option key={days} value={days}>{days} {days === 1 ? 'day' : 'days'}</option>)}
            </select>
          </label>
          <p className="notice">History records actions, decisions and outcomes on this PC. Reducing retention deletes older records when saved. Niyantra does not save microphone audio, screenshots or desktop video.</p>
          <p className="notice">You can cancel an active task with two presses of Escape. A cancelled action may already have changed the target app.</p>
        </>}
      </div>
      {error && <p role="alert" className="panel-error">{error}</p>}
      <footer className="panel-actions">
        <button type="button" className="quiet-button" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className="primary" disabled={busy || (pending && !draft.inspect)}>
          <Check size={16}/>{pending ? 'Save and continue' : 'Save settings'}
        </button>
      </footer>
    </form>
  </Modal>
}
