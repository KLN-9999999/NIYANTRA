import { useEffect, useState } from 'react'
import { Activity, Check, ChevronLeft, ChevronRight, Clock3, Download, History, Search, ShieldCheck, Trash2, TriangleAlert, X } from 'lucide-react'
import { appNames, type Activity as Entry, type Session, type TaskState } from '../../../packages/contracts'
import { Modal, errorText } from './Settings'

const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
export const label = (value: string) => {
  const words = value.toLowerCase().replaceAll('_', ' ')
  return words[0].toUpperCase() + words.slice(1)
}

function Timeline({ entries }: { entries: Entry[] }) {
  return <ol className="timeline">
    {entries.toReversed().map(({ at, level, message, duration }, i) => {
      const Icon = level === 'verified' ? Check : level === 'warning' ? TriangleAlert : level === 'approval' ? ShieldCheck : Clock3
      return <li key={`${at}-${entries.length - i}`} className={level}>
        <Icon size={15} aria-hidden="true"/>
        <div>{message}<small>{time.format(at)}{duration !== undefined && ` · ${(duration / 1000).toFixed(2)}s`}</small></div>
      </li>
    })}
  </ol>
}

export function ActivityPanel({ task, close }: { task: TaskState; close(): void }) {
  return <aside className="activity-panel" aria-label="Desktop activity">
    <div className="flex items-center justify-between">
      <h2>Desktop activity</h2>
      <button className="icon-button" aria-label="Close activity" onClick={close}><X size={17}/></button>
    </div>
    {task.id ? <>
      <dl className="activity-meta">
        <div><dt>Status</dt><dd>{label(task.phase)}</dd></div>
        <div><dt>Last app</dt><dd>{task.app ? appNames[task.app] : '—'}</dd></div>
        <div><dt>Last check</dt><dd>{task.observedAt ? time.format(task.observedAt) : '—'}</dd></div>
      </dl>
      <Timeline entries={task.activities}/>
    </> : <div className="empty">
      <Activity size={26}/><h3>No active task</h3>
      <p>The current app, actions and verification results will appear here.</p>
    </div>}
  </aside>
}

export function HistoryPanel({ close, readOnly }: { close(): void; readOnly: boolean }) {
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const [version, setVersion] = useState(0)
  const [rows, setRows] = useState<Session[]>()
  const [selected, setSelected] = useState<Session>()
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let valid = true
    const timer = setTimeout(() => {
      void window.niyantra.request({ type: 'history', query, offset }).then(result => {
        if (valid) setRows(result)
      }).catch(err => { if (valid) setError(errorText(err)) })
    }, 120)
    return () => { valid = false; clearTimeout(timer) }
  }, [query, offset, version])

  async function manage(type: 'clear' | 'export' | 'delete') {
    try {
      if (type === 'delete') await window.niyantra.request({ type, id: selected!.id })
      else await window.niyantra.request({ type })
      setConfirm(false)
      setSelected(undefined)
      setOffset(0)
      setVersion(v => v + 1)
    } catch (err) { setError(errorText(err)) }
  }

  return <Modal title="Task history" close={close}>
    {selected ? <>
      <div className="panel-content">
        <button className="quiet-button" onClick={() => { setSelected(undefined); setConfirm(false) }}><ChevronLeft size={16}/> All tasks</button>
        <h2 className="history-title">{selected.title}</h2>
        <small>{date.format(selected.started)} · {label(selected.phase)}</small>
        <Timeline entries={selected.activities}/>
      </div>
      <footer className="panel-actions">
        {confirm && <button autoFocus className="quiet-button" onClick={() => setConfirm(false)}>Keep task</button>}
        <button className="quiet-button danger" disabled={readOnly} onClick={() => confirm ? void manage('delete') : setConfirm(true)}>
          <Trash2 size={15}/>{confirm ? 'Confirm deletion' : 'Delete task'}
        </button>
      </footer>
    </> : <>
      <div className="panel-content">
        <search className="search-field"><Search size={16}/>
          <input type="search" aria-label="Search history" placeholder="Search tasks and actions" value={query} maxLength={120}
            onChange={event => { setQuery(event.target.value); setOffset(0) }}/>
        </search>
        {!rows ? <p className="hint">Loading history…</p> : rows.length ?
          <ul className="history-list">{rows.map(row => <li key={row.id}>
            <button onClick={() => setSelected(row)}>
              <span className="min-w-0 flex-1 truncate">{row.title}<small>{date.format(row.started)}</small></span>
              <span className="muted">{label(row.phase)}</span><ChevronRight size={17}/>
            </button>
          </li>)}</ul> :
          <div className="empty"><History size={26}/><h3>{query || offset ? 'No matching tasks' : 'No tasks yet'}</h3>
            <p>{query || offset ? 'Try another search.' : 'Completed, stopped and failed tasks will appear here.'}</p>
          </div>}
      </div>
      <footer className="panel-actions">
        <button className="quiet-button danger" disabled={readOnly || !rows?.length} onClick={() => void manage('clear')}><Trash2 size={15}/>Clear all</button>
        <button className="quiet-button" disabled={readOnly || !rows?.length} onClick={() => void manage('export')}><Download size={15}/>Export</button>
        <span className="flex-1"/>
        {offset > 0 && <button className="quiet-button" onClick={() => setOffset(o => o - 30)}>Previous</button>}
        {rows?.length === 30 && <button className="quiet-button" onClick={() => setOffset(o => o + 30)}>Next</button>}
      </footer>
    </>}
    {error && <p role="alert" className="panel-error">{error}</p>}
  </Modal>
}
