import { join } from 'node:path'
import { BrowserWindow, screen, type BrowserWindowConstructorOptions } from 'electron'
import { running, type Annotation, type DesktopState } from '../../../packages/contracts'

export const html = join(__dirname, '../renderer/index.html')

function create(options: BrowserWindowConstructorOptions) {
  const window = new BrowserWindow({
    show: false, autoHideMenuBar: true, ...options,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true,
      nodeIntegration: false, webviewTag: false, webSecurity: true, spellcheck: false,
    },
  })
  window.removeMenu()
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', e => e.preventDefault())
  window.webContents.on('will-attach-webview', e => e.preventDefault())
  return window
}

export function commandWindow() {
  return create({
    width: 1080, height: 748, minWidth: 660, minHeight: 540,
    title: 'Niyantra', backgroundColor: '#0d1016', titleBarStyle: 'hidden',
    titleBarOverlay: { height: 48, color: '#0d1016', symbolColor: '#c3c8d3' },
  })
}

export class Overlay {
  private window?: BrowserWindow
  private ready = false
  private next?: DesktopState

  update(state: DesktopState) {
    const { task, preferences: prefs, voice } = state
    const mic = voice.input !== 'IDLE'
    const show = (prefs.overlay && running(task.phase)) || task.capturing || mic
    this.next = state
    if (!show) { this.window?.hide(); return }
    if (!this.window) {
      const window = this.window = create({
        transparent: true, frame: false, focusable: false, alwaysOnTop: true, skipTaskbar: true,
        movable: false, resizable: false, hasShadow: false, fullscreenable: false,
      })
      window.setIgnoreMouseEvents(true)
      window.setContentProtection(true)
      window.on('closed', () => { this.window = undefined; this.ready = false })
      window.webContents.on('did-finish-load', () => {
        this.ready = true
        if (this.next) this.update(this.next)
      })
      void window.loadFile(html, { hash: 'overlay' })
    }
    if (!this.ready) return
    const box = prefs.overlay && task.targetBox ? screen.screenToDipRect(null, task.targetBox) : null
    const display = box ? screen.getDisplayMatching(box) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const area = display.workArea
    this.window.setBounds(area)
    const label = mic ? (voice.input === 'CONNECTING' ? 'Connecting microphone' : 'Mic on') : ''
    const action = task.capturing ? 'Capturing window' : prefs.overlay && running(task.phase) ? task.status : ''
    const annotation: Annotation = {
      status: [label, action].filter(Boolean).join(' · '), corner: prefs.corner,
      box: box && { ...box, x: box.x - area.x, y: box.y - area.y },
      phase: task.phase, capturing: task.capturing,
    }
    this.window.webContents.send('operator:annotation', annotation)
    if (!this.window.isVisible()) this.window.showInactive()
  }

  close() { this.next = undefined; this.window?.destroy() }
}
