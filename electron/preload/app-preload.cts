// Preload：唯一暴露给 Renderer 的窄接口（SPEC 2.3 / 16 章）。
//
// 约束：
//   - 不暴露 ipcRenderer 本体、不提供任意通道名、任意路径或任意命令能力。
//   - 载荷校验与 sender 校验在 Main 侧完成，这里不做信任判断。
//   - 该文件编译为 CommonJS（.cts → .cjs），满足 sandbox:true 的 preload 要求。

import { contextBridge, ipcRenderer } from 'electron'

type MessageListener = (value: unknown) => void

const CHANNELS = {
  readSnapshot: 'app:read-snapshot',
  subscribe: 'app:snapshot',
  requestInput: 'app:request-input',
  interact: 'app:interact',
  dragCheckpoint: 'app:drag-checkpoint',
  hitReport: 'app:hit-report',
  inputSubmit: 'app:input-submit',
  maskUpload: 'app:mask-upload',
  maskAtlasUpload: 'app:mask-atlas-upload',
  maskPoseUpdate: 'app:mask-pose-update',
  positionCheckpoint: 'app:position-checkpoint',
} as const

/** 订阅白名单：仅快照推送与 Main 主动请求输入两个通道。 */
const SUBSCRIPTIONS = [CHANNELS.subscribe, CHANNELS.requestInput] as const

function subscribe(channel: string, listener: MessageListener): () => void {
  if (typeof listener !== 'function') throw new TypeError('listener')
  if (!(SUBSCRIPTIONS as readonly string[]).includes(channel)) throw new Error('channel')
  const handler = (_event: unknown, value: unknown): void => { listener(value) }
  ipcRenderer.on(channel, handler)
  return () => { ipcRenderer.removeListener(channel, handler) }
}

contextBridge.exposeInMainWorld('appBridge', {
  readSnapshot: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.readSnapshot),
  subscribe: (listener: MessageListener): (() => void) => subscribe(CHANNELS.subscribe, listener),
  onRequestInput: (listener: MessageListener): (() => void) => subscribe(CHANNELS.requestInput, listener),
  interact: (action: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.interact, action),
  dragCheckpoint: (value: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.dragCheckpoint, value),
  hitReport: (value: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.hitReport, value),
  submitInput: (value: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.inputSubmit, value),
  uploadMask: (value: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.maskUpload, value),
  uploadMaskAtlas: (value: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.maskAtlasUpload, value),
  updateMaskPose: (value: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.maskPoseUpdate, value),
  reportPosition: (value: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.positionCheckpoint, value),
})
