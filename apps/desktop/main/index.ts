import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, dialog, ipcMain, powerMonitor, session } from 'electron'
import { Operator } from '../../../packages/agent'
import { BrowserAutomationService } from '../../../packages/automation/browser'
import { WindowsHost } from '../../../packages/automation/native'
import { request, type DesktopState, type Preferences } from '../../../packages/contracts'
import type { Approval } from '../../../packages/policy'
import { Sarvam } from '../../../packages/sarvam'
import { Journal } from '../../../packages/storage'
import { VoiceSession } from '../../../packages/voice'
import { commandWindow, html, Overlay } from './windows'

// Only the separate test:live runner accepts this variable. Do not pass it to a renderer or browser.
delete process.env.SARVAM_API_KEY
app.setName('Niyantra')
app.enableSandbox()
if (!app.requestSingleInstanceLock()) app.quit()
else void app.whenReady().then(start).catch(() => {
  dialog.showErrorBox('Niyantra could not start', 'Check the Windows installation and local application data permissions.')
  app.quit()
})

async function start() {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  const journal = new Journal(join(app.getPath('userData'), 'history.sqlite'))
  let prefs = journal.settings()
  const main = commandWindow()
  const overlay = new Overlay()
  const browser = new BrowserAutomationService()
  const helperDir = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'artifacts')
  const port = new WindowsHost(join(helperDir, 'native', 'Niyantra.Windows.exe'))
  let native = false
  let configured = false
  let problem = ''
  let closing = false
  let busy = false
  let pendingUpdate = false
  let providerInstance: Sarvam | undefined

  function state(): DesktopState {
    return { native, configured, preferences: prefs, task: agent.state, voice: voice.state, problem }
  }
  function changed() {
    if (closing || pendingUpdate) return
    pendingUpdate = true
    setImmediate(() => {
      pendingUpdate = false
      if (closing || main.isDestroyed()) return
      const current = state()
      main.webContents.send('operator:state', current)
      overlay.update(current)
    })
  }
  async function provider(): Promise<Sarvam> {
    if (!native || !configured || !prefs.cloud) throw new Error('Set a Sarvam key and enable cloud access in Settings.')
    if (!providerInstance) {
      const key = await port.credential()
      if (!prefs.cloud || !configured || closing) throw new Error('Cloud access was revoked.')
      providerInstance = new Sarvam(key, usage => {
        if (closing) return
        try { journal.usage(agent.active ? agent.state.id : null, usage) }
        catch { problem = 'Could not record provider usage. Check local storage.'; changed() }
      })
    }
    return providerInstance
  }
  async function approve({ title, detail, allow }: Approval, signal: AbortSignal) {
    const { response } = await dialog.showMessageBox(main, {
      type: 'question', title: 'Niyantra · Review action', message: title, detail,
      buttons: ['Cancel', allow], defaultId: 0, cancelId: 0, noLink: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    })
    return !signal.aborted && response === 1
  }
  function stop() {
    voice.stop()
    agent.cancel()
  }
  const agent: Operator = new Operator({
    port, journal, browser, provider, approve, changed,
    announce: message => { void voice.speak(message, prefs) },
  })
  const voice: VoiceSession = new VoiceSession(port, provider, {
    changed, stop, pause: () => agent.pause(),
    speechStart: () => agent.pause('Listening for your correction.'),
    instruction: text => {
      if (closing || busy || !native || !prefs.microphone || !prefs.cloud) return
      try { agent.submit(text, prefs) }
      catch { stop(); problem = 'Voice instruction could not be started safely.'; changed() }
    },
  })
  port.onEvent = message => {
    if (closing) return
    if (message.kind === 'audio') return voice.pcm(message.pcm)
    if (message.kind === 'micLost') return voice.lost()
    if (message.kind === 'offline') {
      native = false
      providerInstance = undefined
      problem = 'The Windows helper is offline. Restart Niyantra after checking the installation.'
      stop()
      changed()
      return
    }
    if (message.kind === 'emergency' || message.kind === 'takeover') voice.stop()
    agent.nativeEvent(message.kind, message.lease)
  }
  try {
    configured = (await port.hello()).configured
    native = true
  } catch {
    problem = 'Windows helper unavailable. Build or reinstall the desktop app.'
  }

  async function settings(next: Preferences) {
    if (next.cloud && !configured) throw new Error('Add a Sarvam API key first.')
    if (next.control && !next.inspect) throw new Error('Control requires accessibility inspection.')
    if ((next.images || next.microphone || next.speak) && !next.cloud)
      throw new Error('Vision and voice require cloud access.')
    const grants = [
      next.inspect && !prefs.inspect && 'Inspect supported applications using Windows accessibility.',
      next.control && !prefs.control && 'Launch and control allowed applications during your tasks.',
      next.cloud && !prefs.cloud && 'Send instructions and relevant application details to Sarvam AI.',
      next.images && !prefs.images && 'Share a selected app image with Sarvam after approval.',
      next.microphone && !prefs.microphone && 'Stream microphone audio to Sarvam while listening.',
      next.speak && !prefs.speak && 'Send progress messages to Sarvam for speech.',
      next.rememberText && !prefs.rememberText && 'Save instructions and responses in local history.',
    ].filter(Boolean)
    if (grants.length && !await approve({
      title: 'Allow these capabilities?', detail: grants.join('\n\n'), allow: 'Allow',
    }, new AbortController().signal)) throw new Error('Permissions were not changed.')
    journal.save(next)
    if (prefs.cloud !== next.cloud || prefs.rememberText !== next.rememberText) agent.reset()
    prefs = next
    providerInstance = undefined
  }

  ipcMain.handle('operator:request', async (event, payload: unknown) => {
    if (closing || event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame ||
        event.senderFrame.url !== pathToFileURL(html).href) throw new Error('Unknown sender.')
    const parsed = request.safeParse(payload)
    if (!parsed.success) throw new Error('Invalid request.')
    const action = parsed.data
    switch (action.type) {
      case 'snapshot': return state()
      case 'pause': voice.silence(); agent.pause(); return state()
      case 'stop': stop(); return state()
      case 'mute': voice.stopListening(); return state()
      case 'silence': voice.silence(); return state()
      case 'history': return journal.list(action.query, action.offset)
      case 'devices': return port.devices()
    }
    if (busy) throw new Error('Close the current dialog first.')
    if (action.type === 'submit' || action.type === 'resume' || action.type === 'listen') {
      if (!native) throw new Error('The Windows helper is not available.')
      if (prefs.cloud && !configured) throw new Error('Set a Sarvam key or switch to local commands.')
      voice.silence()
      if (action.type === 'submit') agent.submit(action.text, prefs)
      else if (action.type === 'resume') agent.resume(prefs)
      else await voice.listen(prefs)
      return state()
    }
    if (agent.active || voice.state.input !== 'IDLE') throw new Error('Stop the current session first.')
    busy = true
    try {
      voice.silence()
      switch (action.type) {
        case 'reset': agent.reset(); break
        case 'settings': await settings(action.value); break
        case 'configure': {
          const owner = main.getNativeWindowHandle().readBigUInt64LE().toString()
          if (await port.configure(owner)) {
            providerInstance = undefined
            configured = (await port.hello()).configured
          }
          break
        }
        case 'forget':
          if (await approve({ title: 'Remove your Sarvam key?', detail: 'Cloud processing and voice will be turned off.', allow: 'Remove' }, new AbortController().signal)) {
            await port.forget()
            configured = false
            providerInstance = undefined
            await settings({ ...prefs, cloud: false, images: false, microphone: false, speak: false })
          }
          break
        case 'delete':
          journal.remove(action.id)
          if (action.id === agent.state.id) agent.reset()
          break
        case 'clear':
          if (await approve({ title: 'Clear all local history?', detail: 'Saved tasks, transcripts and action records will be permanently deleted.', allow: 'Clear history' }, new AbortController().signal)) {
            journal.clear()
            agent.reset()
          }
          break
        case 'export': {
          const save = await dialog.showSaveDialog(main, {
            title: 'Export local history including saved transcripts', defaultPath: 'niyantra-history.json',
            filters: [{ name: 'JSON', extensions: ['json'] }],
          })
          if (!save.canceled && save.filePath) await writeFile(save.filePath, JSON.stringify(journal.export(), null, 2), 'utf8')
          break
        }
      }
      changed()
      return state()
    } finally { busy = false }
  })

  powerMonitor.on('lock-screen', stop)
  powerMonitor.on('suspend', stop)
  main.webContents.on('did-start-navigation', () => { if (agent.active || voice.state.input !== 'IDLE') stop() })
  main.webContents.on('render-process-gone', () => app.quit())
  main.on('unresponsive', stop)
  main.on('close', () => {
    if (closing) return
    closing = true
    stop()
    providerInstance = undefined
    browser.close()
    overlay.close()
    port.close()
    journal.close()
    app.quit()
  })
  app.on('second-instance', () => { if (main.isMinimized()) main.restore(); main.focus() })
  await main.loadFile(html)
  main.show()
}
