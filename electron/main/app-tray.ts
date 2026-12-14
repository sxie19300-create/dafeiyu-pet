// 托盘与用户最高控制权入口（SPEC 13.3 / v1_1.md 第 2.2 节第四层）。
//
// 用户层操作永远优先：手动隐藏可以被用户恢复，但任何自动放行都不得覆盖手动隐藏；
// 暂停后不再自动显示桌宠。

import { Menu, Tray, nativeImage } from 'electron'
import type { ActivityProfileMode, SafetyStatus } from '../../src/shared/contracts.js'

export type TrayActions = Readonly<{
  toggleVisible(): void
  togglePause(): void
  requestInput(): void
  /** 召回正在（或已经）躲到屏幕边缘的表演角色；非表演态下为空操作。 */
  recallPerformance?(): void
  setActivityMode?(mode: ActivityProfileMode): void
  openSettings?(): void
  exportDiagnostics?(): void
  emergencyHide(): void
  quit(): void
}>

export type TrayHandle = Readonly<{
  refresh(status: SafetyStatus, visible: boolean, paused: boolean, mode?: ActivityProfileMode): void
  destroy(): void
}>

export function createTray(iconPath: string, actions: TrayActions, initial: SafetyStatus): TrayHandle {
  const image = nativeImage.createFromPath(iconPath)
  const tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image)
  tray.setToolTip('大肥鱼桌面生命体')

  const rebuild = (
    status: SafetyStatus,
    visible: boolean,
    paused: boolean,
    activityMode: ActivityProfileMode = 'normal',
  ): void => {
    const modeItems = actions.setActivityMode
      ? [{
          label: '互动模式',
          submenu: [
            { label: '安静（不主动打扰）', type: 'radio' as const, checked: activityMode === 'quiet', click: () => actions.setActivityMode?.('quiet') },
            { label: '普通（自然互动）', type: 'radio' as const, checked: activityMode === 'normal', click: () => actions.setActivityMode?.('normal') },
            { label: '活泼（积极探索）', type: 'radio' as const, checked: activityMode === 'lively', click: () => actions.setActivityMode?.('lively') },
          ],
        }]
      : []
    const toolItems = [
      ...(actions.openSettings ? [{ label: '设置…', click: () => actions.openSettings?.() }] : []),
      ...(actions.exportDiagnostics ? [{ label: '导出脱敏诊断包', click: () => actions.exportDiagnostics?.() }] : []),
    ]
    const menu = Menu.buildFromTemplate([
      {
        label: visible ? '隐藏大肥鱼' : '显示大肥鱼',
        click: () => actions.toggleVisible(),
      },
      {
        label: paused ? '恢复自主生活' : '暂停自主生活',
        click: () => actions.togglePause(),
      },
      ...modeItems,
      { type: 'separator' },
      ...(actions.recallPerformance
        ? [{ label: '叫它出来（结束躲藏）', click: () => actions.recallPerformance?.() }]
        : []),
      {
        label: '打开聊天输入',
        click: () => actions.requestInput(),
      },
      ...toolItems,
      {
        label: '紧急隐藏（Ctrl+Alt+Shift+H）',
        click: () => actions.emergencyHide(),
      },
      { type: 'separator' },
      {
        label: paused
          ? '状态：已暂停自主生活'
          : visible
            ? '状态：正在桌面陪伴你'
            : status.phase === 'hidden-manual'
              ? '状态：已手动隐藏'
              : '状态：全屏/安全自动避让中',
        enabled: false,
      },
      { type: 'separator' },
      { label: '退出', click: () => actions.quit() },
    ])
    tray.setContextMenu(menu)
  }

  rebuild(initial, false, false, 'normal')
  tray.on('click', () => actions.toggleVisible())

  return {
    refresh: (status, visible, paused, mode) => rebuild(status, visible, paused, mode),
    destroy: () => tray.destroy(),
  }
}

/** 全局紧急隐藏热键（不合格的组合会被 Electron 拒绝，调用方需记录失败）。 */
export const EMERGENCY_HOTKEY = 'Control+Alt+Shift+H'
