// Main 侧 IPC 注册：白名单通道 + sender 身份校验 + 载荷校验 + 编号代次防护。

import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { AlphaMaskAtlasUpload, AlphaMaskPoseUpdate, AlphaMaskUpload, AppSnapshot, CharacterHitArea, DragCheckpoint, HitReport, InputSubmit, PositionCheckpoint, RendererInteraction } from '../../../src/shared/contracts.js'
import { IPC } from '../../../src/shared/contracts.js'
import { isAlphaMaskAtlasUpload, isAlphaMaskPoseUpdate, isAlphaMaskUpload, isDragCheckpoint, isHitReport, isInputSubmit, isPositionCheckpoint, isRendererInteraction } from './app-validators.js'

export type AppIpcHandlers = Readonly<{
  readSnapshot(): AppSnapshot
  interact(action: RendererInteraction): boolean
  dragCheckpoint(value: DragCheckpoint): boolean
  hitReport(value: HitReport): boolean
  inputSubmit(value: InputSubmit): boolean
  maskUpload(value: AlphaMaskUpload): boolean
  maskAtlasUpload?(value: AlphaMaskAtlasUpload): boolean
  maskPoseUpdate?(value: AlphaMaskPoseUpdate): boolean
  positionCheckpoint(value: PositionCheckpoint): boolean
  /** 命中变化映射到窗口穿透策略。 */
  applyHit(value: HitReport): void
}>

export type AppIpcOptions = Readonly<{
  webContents: WebContents
  /** 允许的页面 URL 前缀（file:// 绝对路径）。 */
  rendererUrlPrefix: string
}>

export function registerAppIpc(handlers: AppIpcHandlers, options: AppIpcOptions): () => void {
  const trusted = (event: IpcMainInvokeEvent): boolean => {
    if (event.sender !== options.webContents) return false
    const frame = event.senderFrame
    if (frame === null || frame === undefined) return false
    const url = frame.url
    return typeof url === 'string' && url.startsWith(options.rendererUrlPrefix)
  }

  const rejectUntrusted = (event: IpcMainInvokeEvent): boolean => {
    if (trusted(event)) return false
    // 不抛异常、不打印载荷，避免把不可信内容带进日志。
    return true
  }

  const disposers: Array<() => void> = []

  const handle = <T>(channel: string, run: (value: unknown) => T): void => {
    ipcMain.handle(channel, (event, value: unknown) => {
      if (rejectUntrusted(event)) return null
      return run(value)
    })
    disposers.push(() => ipcMain.removeHandler(channel))
  }

  handle(IPC.readSnapshot, () => handlers.readSnapshot())
  handle(IPC.interact, value => (isRendererInteraction(value) ? handlers.interact(value) : false))
  handle(IPC.dragCheckpoint, value => (isDragCheckpoint(value) ? handlers.dragCheckpoint(value) : false))
  handle(IPC.hitReport, value => {
    if (!isHitReport(value)) return false
    handlers.applyHit(value)
    return handlers.hitReport(value)
  })
  handle(IPC.inputSubmit, value => (isInputSubmit(value) ? handlers.inputSubmit(value) : false))
  handle(IPC.maskUpload, value => (isAlphaMaskUpload(value) ? handlers.maskUpload(value) : false))
  handle(IPC.maskAtlasUpload, value => (isAlphaMaskAtlasUpload(value) && handlers.maskAtlasUpload ? handlers.maskAtlasUpload(value) : false))
  handle(IPC.maskPoseUpdate, value => (isAlphaMaskPoseUpdate(value) && handlers.maskPoseUpdate ? handlers.maskPoseUpdate(value) : false))
  handle(IPC.positionCheckpoint, value => (isPositionCheckpoint(value) ? handlers.positionCheckpoint(value) : false))

  return () => {
    for (const dispose of disposers) dispose()
  }
}

/** 供 Main 内部使用的推送通道（Renderer 只能接收，不能调用）。 */
export function pushSnapshot(webContents: WebContents, snapshot: AppSnapshot): void {
  if (webContents.isDestroyed()) return
  webContents.send(IPC.subscribe, snapshot)
}

export type { CharacterHitArea }
