import { DatabaseSync } from 'node:sqlite'
import { preferences, type Activity, type Phase, type Preferences, type Session } from '../contracts'

export interface Usage {
  model: string
  durationMs: number
  inputTokens?: number
  outputTokens?: number
  audioSeconds?: number
}

export class Journal {
  private readonly db: DatabaseSync

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 1500;')
    const version = this.db.prepare('PRAGMA user_version').get()!.user_version
    if (version === 0) this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, started INTEGER NOT NULL, ended INTEGER, title TEXT NOT NULL, phase TEXT NOT NULL
      ) STRICT;
      CREATE INDEX sessions_by_date ON sessions(started DESC);
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,
        at INTEGER NOT NULL, phase TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, duration INTEGER
      ) STRICT;
      CREATE INDEX events_by_session ON events(session,seq);
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,
        at INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL
      ) STRICT;
      CREATE TABLE usage (
        id INTEGER PRIMARY KEY, session TEXT REFERENCES sessions ON DELETE CASCADE,
        at INTEGER NOT NULL, model TEXT NOT NULL, duration INTEGER NOT NULL,
        input_tokens INTEGER, output_tokens INTEGER, audio_seconds REAL
      ) STRICT;
      PRAGMA user_version = 1;
      COMMIT;
    `)
    else if (version !== 1) throw new Error('Unsupported history format. No tasks started.')
    // A crash can leave an external mutation in an unknown state. Never replay it.
    const interrupted = this.db.prepare('SELECT id FROM sessions WHERE ended IS NULL').all()
    for (const { id } of interrupted) {
      this.record(String(id), {
        at: Date.now(), phase: 'FAILED', level: 'warning',
        message: 'Interrupted by shutdown. Check the desktop before retrying.',
      })
    }
    this.prune()
  }

  private transaction(run: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try { run(); this.db.exec('COMMIT') }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  settings(): Preferences {
    const row = this.db.prepare('SELECT value FROM settings WHERE id = 1').get()
    return preferences.parse(row ? JSON.parse(String(row.value)) : {})
  }

  save(value: Preferences) {
    this.db.prepare('INSERT OR REPLACE INTO settings(id,value) VALUES(1,?)').run(JSON.stringify(preferences.parse(value)))
    this.prune()
  }

  prune(now = Date.now()) {
    const cutoff = now - this.settings().retentionDays * 86_400_000
    this.db.prepare('DELETE FROM sessions WHERE ended < ?').run(cutoff)
    this.db.prepare('DELETE FROM usage WHERE at < ?').run(cutoff)
  }

  begin(id: string, goal: string) {
    this.prune()
    const keep = this.settings().rememberText
    const title = keep ? goal.slice(0, 100) : 'Desktop task'
    this.transaction(() => {
      this.db.prepare('INSERT INTO sessions VALUES (?, ?, NULL, ?, ?)').run(id, Date.now(), title, 'UNDERSTANDING')
      if (keep) this.turn(id, 'user', goal)
    })
  }

  turn(id: string, role: 'user' | 'assistant', text: string) {
    if (this.settings().rememberText)
      this.db.prepare('INSERT INTO turns(session, at, role, content) VALUES (?,?,?,?)').run(id, Date.now(), role, text)
  }

  // Messages here are application-authored. Never pass a provider body, tool arguments or an image.
  record(id: string, activity: Activity) {
    const { at, phase, level, message, duration } = activity
    const ended = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(phase) ? at : null
    this.transaction(() => {
      const { changes } = this.db.prepare('UPDATE sessions SET phase=?,ended=? WHERE id=? AND ended IS NULL')
        .run(phase, ended, id)
      if (!changes) throw new Error('Session is closed.')
      this.db.prepare('INSERT INTO events(session,at,phase,level,message,duration) VALUES(?,?,?,?,?,?)')
        .run(id, at, phase, level, message, duration === undefined ? null : Math.round(duration))
      if (phase === 'EXECUTING') {
        this.db.prepare("UPDATE sessions SET title=? WHERE id=? AND title='Desktop task'").run(message, id)
      }
    })
  }

  usage(session: string | null, usage: Usage) {
    this.db.prepare(`INSERT INTO usage(session,at,model,duration,input_tokens,output_tokens,audio_seconds)
      VALUES((SELECT id FROM sessions WHERE id=?),?,?,?,?,?,?)`).run(
      session, Date.now(), usage.model, Math.round(usage.durationMs), usage.inputTokens ?? null,
      usage.outputTokens ?? null, usage.audioSeconds ?? null,
    )
  }

  list(query = '', offset = 0, limit = 30): Session[] {
    const rows = this.db.prepare(`SELECT * FROM sessions s WHERE instr(lower(title),lower(?)) OR
        EXISTS(SELECT 1 FROM events WHERE session=s.id AND instr(lower(message),lower(?))) OR
        EXISTS(SELECT 1 FROM turns WHERE session=s.id AND instr(lower(content),lower(?)))
        ORDER BY started DESC, rowid DESC LIMIT ? OFFSET ?`).all(query, query, query, limit, offset)
    const events = this.db.prepare('SELECT at,phase,level,message,duration FROM events WHERE session=? ORDER BY seq')
    return rows.map(row => ({
      id: String(row.id), title: String(row.title), started: Number(row.started),
      ended: row.ended === null ? null : Number(row.ended), phase: row.phase as Phase,
      activities: events.all(row.id).map(e => ({
        at: Number(e.at), phase: e.phase as Phase, level: e.level as Activity['level'],
        message: String(e.message), duration: e.duration === null ? undefined : Number(e.duration),
      })),
    }))
  }

  export() {
    return {
      sessions: this.list('', 0, -1),
      turns: this.db.prepare('SELECT session, at, role, content FROM turns ORDER BY id').all(),
      usage: this.db.prepare('SELECT * FROM usage ORDER BY id').all(),
    }
  }

  remove(id: string) { this.db.prepare('DELETE FROM sessions WHERE id=? AND ended IS NOT NULL').run(id) }
  clear() { this.db.exec('DELETE FROM sessions WHERE ended IS NOT NULL; DELETE FROM usage WHERE session IS NULL;') }
  close() { this.db.close() }
}
