// 独立设置窗口管理器（SPEC 16 章 / v1_1.md Phase 9）。
// 安全配置与主桌宠窗一致：contextIsolation=true、sandbox=true、nodeIntegration=false，
// 仅对设置窗自身 webContents + settings.html file:// 前缀放行白名单 IPC。

import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { pathToFileURL } from 'node:url'
import type { MemoryCategory } from '../services/adapters/memory-adapter.js'
import type { PersistedConfigV1 } from '../services/storage/storage-schema.js'
import { validateConfig } from '../services/storage/storage-schema.js'

export type SettingsWindowHandlers = Readonly<{
  readConfig(): PersistedConfigV1
  saveConfig(next: PersistedConfigV1): { ok: boolean; error?: string }
  listMemories(): Promise<readonly unknown[]>
  addMemory(category: MemoryCategory, content: string): Promise<{ ok: boolean; reason: string }>
  updateMemory(id: string, content: string): Promise<{ ok: boolean; reason: string }>
  forgetMemory(id: string): Promise<boolean>
  exportMemories(): Promise<{ ok: boolean; filePath?: string; error?: string }>
  resetMemories(): Promise<boolean>
  exportDiagnostics(): { ok: boolean; filePath?: string; error?: string }
  testAiEndpoint?(endpoint: string, model: string): Promise<{ ok: boolean; status: number; latencyMs: number; error: string | null }>
  readCompanionArchive?(): unknown
}>

export type SettingsWindowOptions = Readonly<{
  settingsHtml: string
  settingsPreload: string
  handlers: SettingsWindowHandlers
}>

const SETTINGS_CHANNELS = [
  'settings:read-config',
  'settings:save-config',
  'settings:memory-list',
  'settings:memory-add',
  'settings:memory-update',
  'settings:memory-forget',
  'settings:memory-export',
  'settings:memory-reset',
  'settings:export-diagnostics',
  'settings:test-ai-endpoint',
  'settings:companion-archive',
] as const

export class SettingsWindowManager {
  private readonly options: SettingsWindowOptions
  private readonly urlPrefix: string
  private win: BrowserWindow | null = null
  private ipcRegistered = false

  constructor(options: SettingsWindowOptions) {
    this.options = options
    this.urlPrefix = pathToFileURL(options.settingsHtml).toString()
  }

  open(): void {
    if (this.win !== null && !this.win.isDestroyed()) {
      this.win.show()
      this.win.focus()
      return
    }
    this.ensureIpc()
    const win = new BrowserWindow({
      width: 560,
      height: 680,
      resizable: true,
      minimizable: true,
      maximizable: false,
      autoHideMenuBar: true,
      title: '大肥鱼设置',
      webPreferences: {
        preload: this.options.settingsPreload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', event => event.preventDefault())
    win.on('closed', () => {
      if (this.win === win) this.win = null
    })
    this.win = win
    void win.loadURL(this.urlPrefix)
  }

  destroy(): void {
    if (this.win !== null && !this.win.isDestroyed()) this.win.destroy()
    this.win = null
    if (this.ipcRegistered) {
      for (const ch of SETTINGS_CHANNELS) ipcMain.removeHandler(ch)
      this.ipcRegistered = false
    }
  }

  private trusted(event: IpcMainInvokeEvent): boolean {
    if (this.win === null || this.win.isDestroyed()) return false
    if (event.sender !== this.win.webContents) return false
    const url = event.senderFrame?.url
    return typeof url === 'string' && url.startsWith(this.urlPrefix)
  }

  private ensureIpc(): void {
    if (this.ipcRegistered) return
    this.ipcRegistered = true
    const { handlers } = this.options

    ipcMain.handle('settings:read-config', event => (this.trusted(event) ? handlers.readConfig() : null))
    ipcMain.handle('settings:save-config', (event, raw: unknown) => {
      if (!this.trusted(event)) return { ok: false, error: 'untrusted' }
      try {
        const validated = validateConfig(raw)
        return handlers.saveConfig(validated)
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'invalid-config' }
      }
    })
    ipcMain.handle('settings:memory-list', event => (this.trusted(event) ? handlers.listMemories() : []))
    ipcMain.handle('settings:memory-add', (event, raw: unknown) => {
      if (!this.trusted(event) || typeof raw !== 'object' || raw === null) {
        return { ok: false, reason: 'invalid' }
      }
      const rec = raw as Record<string, unknown>
      if (typeof rec['category'] !== 'string' || typeof rec['content'] !== 'string') {
        return { ok: false, reason: 'invalid' }
      }
      return handlers.addMemory(rec['category'] as MemoryCategory, rec['content'])
    })
    ipcMain.handle('settings:memory-update', (event, raw: unknown) => {
      if (!this.trusted(event) || typeof raw !== 'object' || raw === null) {
        return { ok: false, reason: 'invalid' }
      }
      const rec = raw as Record<string, unknown>
      if (typeof rec['id'] !== 'string' || typeof rec['content'] !== 'string') {
        return { ok: false, reason: 'invalid' }
      }
      return handlers.updateMemory(rec['id'], rec['content'])
    })
    ipcMain.handle('settings:memory-forget', (event, id: unknown) =>
      this.trusted(event) && typeof id === 'string' ? handlers.forgetMemory(id) : false,
    )
    ipcMain.handle('settings:memory-export', event =>
      this.trusted(event) ? handlers.exportMemories() : { ok: false, error: 'untrusted' },
    )
    ipcMain.handle('settings:memory-reset', event => (this.trusted(event) ? handlers.resetMemories() : false))
    ipcMain.handle('settings:export-diagnostics', event =>
      this.trusted(event) ? handlers.exportDiagnostics() : { ok: false, error: 'untrusted' },
    )
    ipcMain.handle('settings:test-ai-endpoint', (event, raw: unknown) => {
      if (!this.trusted(event) || !handlers.testAiEndpoint || typeof raw !== 'object' || raw === null) {
        return { ok: false, status: 0, latencyMs: 0, error: 'unavailable' }
      }
      const rec = raw as Record<string, unknown>
      if (typeof rec['endpoint'] !== 'string' || typeof rec['model'] !== 'string') {
        return { ok: false, status: 0, latencyMs: 0, error: 'invalid' }
      }
      return handlers.testAiEndpoint(rec['endpoint'], rec['model'])
    })
    ipcMain.handle('settings:companion-archive', event =>
      this.trusted(event) && handlers.readCompanionArchive ? handlers.readCompanionArchive() : null,
    )
  }
}
