import { contextBridge, ipcRenderer } from 'electron'
import type { Annotation, Bridge, DesktopState } from '../../../packages/contracts'

function subscribe<T>(channel: string, receive: (value: T) => void) {
  const handler = (_event: Electron.IpcRendererEvent, value: T) => receive(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

if (location.hash === '#overlay') {
  contextBridge.exposeInMainWorld('onAnnotation', (receive: (annotation: Annotation) => void) =>
    subscribe('operator:annotation', receive))
} else {
  const bridge: Bridge = {
    request: message => ipcRenderer.invoke('operator:request', message),
    onState: receive => subscribe<DesktopState>('operator:state', receive),
  }
  contextBridge.exposeInMainWorld('niyantra', bridge)
}
