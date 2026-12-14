import { contextBridge, ipcRenderer } from 'electron'
import type { ProbeBridge, ProbeSnapshot } from '../../src/shared/contracts.js'

let current: ((value: ProbeSnapshot) => void) | undefined
ipcRenderer.on('probe:snapshot', (_event, value: ProbeSnapshot) => current?.(value))
const bridge: ProbeBridge = {
  read: () => ipcRenderer.invoke('probe:read'),
  subscribe(listener) {
    if (current || typeof listener !== 'function') throw Error('invalid-subscription')
    current = listener
    return () => { if (current === listener) current = undefined }
  },
  interact: action => ipcRenderer.invoke('probe:act', action)
}
contextBridge.exposeInMainWorld('probe', Object.freeze(bridge))
