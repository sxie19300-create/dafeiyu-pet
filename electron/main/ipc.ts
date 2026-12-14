import type { WebContents, IpcMainInvokeEvent } from 'electron'
import type { ProbeState } from './state.js'

type Source = { sender: object; senderFrame: { url: string } | null }
type Owner = { mainFrame: { url: string }; isDestroyed(): boolean }

export function accepts(owner: Owner, event: Source, url: string) {
  return event.sender === owner && !owner.isDestroyed() && event.senderFrame !== null &&
    event.senderFrame === owner.mainFrame && event.senderFrame.url === url
}

export function bindProbe(owner: WebContents, url: string, state: ProbeState, allowed: () => boolean) {
  const valid = (event: IpcMainInvokeEvent) => accepts(owner, event, url)
  const publish = () => {
    if (!owner.isDestroyed() && owner.mainFrame.url === url) {
      owner.mainFrame.send('probe:snapshot', state.read())
    }
  }
  owner.ipc.handle('probe:read', (event, ...args: unknown[]) => {
    if (!valid(event) || args.length) throw Error('denied')
    return state.read()
  })
  owner.ipc.handle('probe:act', (event, ...args: unknown[]) => {
    if (!valid(event) || args.length !== 1 || !state.act(args[0], allowed())) return false
    publish()
    return true
  })
  return {
    publish,
    dispose() {
      owner.ipc.removeHandler('probe:read')
      owner.ipc.removeHandler('probe:act')
    }
  }
}
