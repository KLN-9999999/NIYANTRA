import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity, AppWindow, ArrowUp, AudioLines, Calculator, Check, ChevronDown, CircleCheck, Cloud,
  Cpu, Eye, EyeOff, History, LoaderCircle, Mic, MicOff, Monitor, MousePointer2, NotebookPen, Pause,
  Play, Plus, Settings as Gear, ShieldCheck, Square, TriangleAlert, VolumeX, X,
} from 'lucide-react'
import { running, type Annotation, type Bridge, type DesktopState, type Preferences, type Request } from '../../../packages/contracts'
import { ActivityPanel, HistoryPanel, label } from './Activity'
import { Settings, errorText, type Page } from './Settings'
import { Mark, Signal } from './Signal'
import './style.css'

declare global {
  interface Window {
    niyantra: Bridge
    onAnnotation(receive: (value: Annotation) => void): () => void
  }
}

function Overlay() {
  const [frame, setFrame] = useState<Annotation>()
  useEffect(() => window.onAnnotation(setFrame), [])
  if (!frame) return null
  const { box, phase, corner } = frame
  return <>
    <div className={`overlay-caption ${corner}`}><Mark/>{frame.status}
      {running(phase) && <span>Esc ×2 to stop</span>}
    </div>
    {box && <div className="highlight" style={{ left: box.x, top: box.y, width: box.width, height: box.height }}>
      <MousePointer2 size={23} fill="currentColor"/>
    </div>}
  </>
}

const examples = [
  { Icon: NotebookPen, name: 'Draft a note', command: 'Write "Niyantra ready" in Notepad', select: 'Niyantra ready' },
  { Icon: Calculator, name: 'Calculate', command: 'Calculate 24 × 18', select: '24 × 18' },
  { Icon: AppWindow, name: 'Open an app', command: 'Open Paint', select: 'Paint' },
]

function Desktop() {
  const [data, setData] = useState<DesktopState>()
  const [text, setText] = useState('')
  const [activity, setActivity] = useState(false)
  const [history, setHistory] = useState(false)
  const [settings, setSettings] = useState<Page>()
  const [pending, setPending] = useState<'task' | 'listen'>()
  const [error, setError] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!window.niyantra) {
      setError('Open Niyantra in the Windows desktop app to access the operator.')
      return
    }
    const remove = window.niyantra.onState(setData)
    void window.niyantra.request({ type: 'snapshot' }).then(setData).catch(err => setError(errorText(err)))
    return remove
  }, [])

  if (!data) return <main className="boot"><Mark/>{error || 'Starting Niyantra…'}</main>
  const { task, voice, preferences: prefs } = data
  const live = running(task.phase)
  const paused = task.phase === 'PAUSED'
  const mic = voice.input !== 'IDLE'
  const idle = !task.id
  const canConfigure = !live && !mic
  const busy = live && !paused
  const StateIcon = task.phase === 'COMPLETED' ? CircleCheck : task.phase === 'FAILED' ? TriangleAlert :
    paused ? Pause : task.phase === 'CANCELLED' ? Square : task.phase === 'WAITING_FOR_APPROVAL' ? ShieldCheck : LoaderCircle

  async function send(message: Exclude<Request, { type: 'devices' | 'history' }>) {
    setError('')
    try {
      const next = await window.niyantra.request(message)
      setData(next)
      if (message.type === 'submit' || message.type === 'reset') setText('')
    } catch (err) { setError(errorText(err)) }
  }

  function start(kind: 'task' | 'listen') {
    if (kind === 'task' && !text.trim()) return
    if (canConfigure) {
      const page = !prefs.inspect || (!prefs.control && !prefs.cloud) ? 'desktop' :
        kind === 'listen' && !prefs.cloud ? 'sarvam' : kind === 'listen' && !prefs.microphone ? 'voice' : null
      if (page) { setPending(kind); setSettings(page); return }
    }
    void send(kind === 'task' ? { type: 'submit', text } : { type: 'listen' })
  }

  async function save(value: Preferences) {
    if (pending && !value.inspect) throw new Error('Enable inspection on the Desktop tab to continue.')
    if (pending === 'task' && !value.cloud && !value.control) throw new Error('Local commands require desktop control.')
    if (pending === 'listen' && !(value.cloud && value.microphone))
      throw new Error('Connect Sarvam AI and enable microphone access on the Voice tab.')
    const next = await window.niyantra.request({ type: 'settings', value })
    setData(next)
    setSettings(undefined)
    setPending(undefined)
    if (pending === 'task') void send({ type: 'submit', text })
    if (pending === 'listen') void send({ type: 'listen' })
  }

  return <div className="shell">
    <header className="titlebar">
      <div className="brand"><Mark/>Niyantra</div>
      <button className="mode" disabled={!canConfigure} onClick={() => setSettings('sarvam')} title="Intelligence settings">
        {prefs.cloud ? <Cloud size={14}/> : <Cpu size={14}/>}{prefs.cloud ? 'Sarvam 105B' : 'Local mode'}<ChevronDown size={13}/>
      </button>
      <nav className="toolbar" aria-label="Operator controls">
        <button className="toolbar-button" onClick={() => setActivity(!activity)} aria-pressed={activity} aria-label="Activity" title="Desktop activity">
          <Activity size={17}/><span>Activity</span></button>
        <button className="toolbar-button" onClick={() => setHistory(true)} aria-label="History" title="Task history">
          <History size={17}/><span>History</span></button>
        <button className="icon-button" onClick={() => setSettings('desktop')} disabled={!canConfigure} aria-label="Settings"
          title={canConfigure ? 'Settings' : 'Stop the active session to change settings'}><Gear size={18}/></button>
      </nav>
    </header>
    <div className="workspace">
      <main className={`operator${idle ? '' : ' has-task'}`}>
        <div className="console">
          {idle ? <>
            <Signal active={mic}/>
            <h1>{voice.input === 'CONNECTING' ? 'Connecting your microphone…' : mic ? 'Listening…' : 'What can I do for you?'}</h1>
            <p className="intro">{mic ? 'Speak naturally. Say “stop” to end the session.' : 'Give me a task to carry out on your desktop.'}</p>
          </> : <section className="current-task" aria-label="Current task">
            <div className="task-heading">
              <div className={`phase ${task.phase.toLowerCase()}`}>
                <StateIcon size={17} className={StateIcon === LoaderCircle ? 'spin' : undefined}/>{label(task.phase)}
              </div>
              {!live && !mic && <button className="quiet-button" onClick={() => void send({ type: 'reset' })}><Plus size={16}/>New task</button>}
            </div>
            <h1>{task.goal}</h1>
            <p role="status" className="task-status">{task.status}</p>
            {task.reply && <p className="reply" dir="auto">{task.reply}</p>}
          </section>}
          {voice.partial && <p className="partial" dir="auto">{voice.partial}</p>}
          {(live || mic || voice.speaking) && <div className="run-controls">
            {live && <button className="secondary" onClick={() => void send({ type: paused ? 'resume' : 'pause' })}>
              {paused ? <Play size={15}/> : <Pause size={15}/>}{paused ? 'Resume' : 'Pause'}</button>}
            {voice.speaking && <button className="secondary" onClick={() => void send({ type: 'silence' })}><VolumeX size={15}/>Mute reply</button>}
            <button className="stop-button" onClick={() => void send({ type: 'stop' })}><Square size={13} fill="currentColor"/>Stop</button>
          </div>}
          <form className="composer" aria-label="Desktop command" onSubmit={event => { event.preventDefault(); start('task') }}>
            <label htmlFor="instruction" className="sr-only">Describe a task</label>
            <textarea id="instruction" name="instruction" rows={2} maxLength={3000} ref={input} value={text}
              placeholder={live ? 'Correct or redirect this task…' : !idle ? 'Give a follow-up instruction…' : 'Describe a task…'}
              onChange={event => setText(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  start('task')
                }
              }}/>
            <div className="composer-tools">
              <button className="scope" type="button" disabled={!canConfigure} onClick={() => setSettings('desktop')}>
                <Monitor size={16}/>{prefs.control ? 'Desktop control' : prefs.inspect ? 'Inspect only' : 'Desktop access off'}<ChevronDown size={14}/>
              </button>
              <span className="flex-1"/>
              <button type="button" disabled={!data.native || (live && !mic && !prefs.microphone)} className={`voice-button${mic ? ' on' : ''}`}
                onClick={() => mic ? void send({ type: 'mute' }) : start('listen')} aria-pressed={mic}
                title={mic ? 'Stop microphone' : 'Start voice input'}>
                {mic ? <AudioLines size={18}/> : <Mic size={17}/>}{mic ? 'Listening' : 'Voice'}
              </button>
              <button type="submit" className="submit" aria-label={live ? 'Redirect task' : 'Run task'} disabled={!data.native || !text.trim()}>
                <ArrowUp size={21} strokeWidth={2.4}/>
              </button>
            </div>
          </form>
          {idle && !mic && <div className="examples" role="group" aria-label="Example instructions">
            {examples.map(({ name, Icon, command, select }) => <button key={name} title={command} onClick={() => {
              setText(command)
              requestAnimationFrame(() => {
                input.current?.focus()
                const at = command.indexOf(select)
                input.current?.setSelectionRange(at, at + select.length)
              })
            }}><Icon size={15}/>{name}</button>)}
          </div>}
          {(error || data.problem || voice.error) && <div role="alert" className="error-message">
            <TriangleAlert size={16}/><span>{error || data.problem || voice.error}</span>
            {error && <button aria-label="Dismiss error" className="icon-button" onClick={() => setError('')}><X size={15}/></button>}
          </div>}
        </div>
      </main>
      {activity && <ActivityPanel task={task} close={() => setActivity(false)}/>}
    </div>
    <footer className="statusbar">
      <span className={busy ? 'accent' : ''}>{busy ? <Eye size={15}/> : <EyeOff size={15}/>}
        {task.capturing ? 'Capturing window' : busy ? 'Inspecting controls' : 'Screen off'}</span>
      <span className={mic ? 'accent' : ''}>{mic ? <Mic size={15}/> : <MicOff size={15}/>}{mic ? 'Mic on' : 'Mic off'}</span>
      {paused && <span className="pause-label"><Check size={15}/>You have control</span>}
      <div className="emergency"><kbd>Esc</kbd><kbd>Esc</kbd> Emergency stop</div>
    </footer>
    {settings && <Settings initial={settings} state={data} pending={!!pending} close={() => { setSettings(undefined); setPending(undefined) }} save={save}/>}
    {history && <HistoryPanel readOnly={!canConfigure} close={() => setHistory(false)}/>}
  </div>
}

const overlay = location.hash === '#overlay'
if (overlay) document.documentElement.classList.add('transparent')
createRoot(document.getElementById('root')!).render(overlay ? <Overlay/> : <Desktop/>)
