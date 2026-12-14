// 设置窗口专用最小权限 Preload（SPEC 16 章）。
// 绝不暴露 ipcRenderer、文件系统或任意通道；全部载荷在 Main 侧校验。

import { contextBridge, ipcRenderer } from 'electron'

const CHANNELS = {
  readConfig: 'settings:read-config',
  saveConfig: 'settings:save-config',
  memoryList: 'settings:memory-list',
  memoryAdd: 'settings:memory-add',
  memoryUpdate: 'settings:memory-update',
  memoryForget: 'settings:memory-forget',
  memoryExport: 'settings:memory-export',
  memoryReset: 'settings:memory-reset',
  exportDiagnostics: 'settings:export-diagnostics',
  testAiEndpoint: 'settings:test-ai-endpoint',
  companionArchive: 'settings:companion-archive',
} as const

contextBridge.exposeInMainWorld('settingsBridge', {
  readConfig: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.readConfig),
  saveConfig: (patch: unknown): Promise<unknown> => ipcRenderer.invoke(CHANNELS.saveConfig, patch),
  listMemories: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.memoryList),
  addMemory: (input: unknown): Promise<unknown> => ipcRenderer.invoke(CHANNELS.memoryAdd, input),
  updateMemory: (input: unknown): Promise<unknown> => ipcRenderer.invoke(CHANNELS.memoryUpdate, input),
  forgetMemory: (id: unknown): Promise<boolean> => ipcRenderer.invoke(CHANNELS.memoryForget, id),
  exportMemories: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.memoryExport),
  resetMemories: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.memoryReset),
  exportDiagnostics: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.exportDiagnostics),
  testAiEndpoint: (input: unknown): Promise<unknown> => ipcRenderer.invoke(CHANNELS.testAiEndpoint, input),
  readCompanionArchive: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.companionArchive),
})
