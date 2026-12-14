// WindowManager：Main 侧唯一持有原生窗口、显示器与 DIP 坐标的模块。
//
// 职责（SPEC 2.3 / 3.2）：
//   - A 策略：一个覆盖活动屏的透明覆盖窗，角色在窗内移动，不移动原生窗口。
//   - B 策略：320×336 DIP 紧凑窗，按 10/20 Hz 节流 setBounds 追随角色，Renderer 负责逐帧插值。
//   - 显示/隐藏、鼠标穿透、焦点都由这里执行；**安全状态机是唯一放行者**，本模块不做安全判断。
//   - 禁止使用 `setIgnoreMouseEvents(..., { forward: true })`（Q1：避免安装 WH_MOUSE_LL 全局钩子）。

import { BrowserWindow, screen } from 'electron'
import type { CharacterHitArea, RectDip, Strategy, WindowLayout } from '../../../src/shared/contracts.js'
import { computeLayout, layoutSignature, toWindowLocal, type DisplayInfo } from './layout.js'

export type WindowManagerOptions = Readonly<{
  strategy: Strategy
  rendererHtml: string
  preload: string
  rendererQuery: string
  moveHz: 10 | 20
  multiDisplayMode?: 'single-only' | 'primary-anchor'
}>

export type DisplaySnapshot = Readonly<{
  displays: readonly DisplayInfo[]
  signature: string
}>

export class WindowManager {
  private window: BrowserWindow | null = null
  private currentLayout: WindowLayout | null = null
  private generation = 0
  private signature = ''
  private ignoringMouse = false
  private visible = false
  private lastBoundsAt = 0
  /** 是否允许窗口保留键盘焦点（只有聊天输入模式为 true）。 */
  private focusMode = false
  /** 交互进行中的判定（拖动/输入）：此时不得主动交还焦点，否则会打断指针捕获。 */
  private interactionGuard: (() => boolean) | null = null
  private readonly options: WindowManagerOptions

  constructor(options: WindowManagerOptions) {
    this.options = options
  }

  get browserWindow(): BrowserWindow {
    if (this.window === null) throw Error('window:not-created')
    return this.window
  }

  get layout(): WindowLayout {
    if (this.currentLayout === null) throw Error('layout:not-ready')
    return this.currentLayout
  }

  get layoutGeneration(): number {
    return this.generation
  }

  get isVisible(): boolean {
    return this.visible
  }

  /** 读取当前显示器拓扑（唯一来源；其他模块不得自行调用 screen）。 */
  readDisplays(): DisplaySnapshot {
    const primaryId = screen.getPrimaryDisplay().id
    const displays = screen.getAllDisplays().map(display => ({
      id: String(display.id),
      boundsDip: rect(display.bounds),
      workAreaDip: rect(display.workArea),
      scaleFactor: display.scaleFactor,
      primary: display.id === primaryId,
    }))
    return { displays, signature: layoutSignature(displays) }
  }

  /** 首次创建隐藏窗口；在安全放行前绝不 show。 */
  create(): BrowserWindow {
    if (this.window !== null) throw Error('window:already-created')
    const snapshot = this.readDisplays()
    const layout = computeLayout(snapshot.displays, this.options.strategy, 1, {
      multiDisplayMode: this.options.multiDisplayMode,
    })
    if (layout === null) throw Error('layout:single-display-required')
    this.generation = 1
    this.currentLayout = layout
    this.signature = snapshot.signature

    const window = new BrowserWindow({
      x: layout.windowDip.x,
      y: layout.windowDip.y,
      width: layout.windowDip.width,
      height: layout.windowDip.height,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      // 必须 focusable：Windows 上 focusable:false 会带上 WS_EX_NOACTIVATE，实测会让
      // Renderer 收不到第一次 mousedown（首击被吞）。被动语义改由「只用 showInactive 显示、
      // 只有聊天输入模式才主动 focus()」保证，而不是靠禁止窗口可聚焦。
      focusable: true,
      acceptFirstMouse: true,
      roundedCorners: false,
      thickFrame: false,
      alwaysOnTop: true,
      webPreferences: {
        preload: this.options.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
        devTools: false,
      },
    })
    window.setAlwaysOnTop(true, 'screen-saver')
    window.setIgnoreMouseEvents(true)
    // 默认被动桌面模式：不进入任何可见的窗口列表，也不抢键盘焦点。
    window.setSkipTaskbar(true)
    this.window = window
    this.ignoringMouse = true
    window.on('closed', () => { this.window = null })
    // 注意：**不要**在 focus 事件里自动 blur。
    // 点击会让窗口获得焦点，而 Renderer 的 press IPC 要晚一个事件循环才到 Main；
    // 若此时立刻 blur，Renderer 会收到 blur 并判定"取消拖动"，表现为 press 之后紧跟 cancel、
    // 永远收不到 release。交还焦点改由交互结束时显式调用 releaseFocus()。
    return window
  }

  /** 依据新拓扑重建布局；返回 true 表示代次变化（调用方必须 fail-closed）。 */
  refreshLayout(): boolean {
    const snapshot = this.readDisplays()
    if (snapshot.signature === this.signature) return false
    const next = computeLayout(snapshot.displays, this.options.strategy, this.generation + 1, {
      multiDisplayMode: this.options.multiDisplayMode,
    })
    this.signature = snapshot.signature
    this.generation += 1
    if (next === null) {
      this.currentLayout = null
      return true
    }
    this.currentLayout = next
    this.applyBounds(next.windowDip)
    this.window?.webContents.send('app:resize', {
      generation: this.generation,
      layout: next,
    })
    return true
  }

  /** 显示：只用 showInactive，绝不抢焦点（SPEC 12.1.1）。 */
  show(): void {
    const window = this.window
    if (window === null) return
    this.applyBounds(this.layout.windowDip)
    window.showInactive()
    this.visible = true
  }

  hide(): void {
    const window = this.window
    if (window === null) return
    this.setFocusable(false)
    window.hide()
    this.visible = false
  }

  /** 鼠标穿透切换；仅在命中状态变化时调用（Q1）。 */
  setIgnoreMouse(ignore: boolean): void {
    const window = this.window
    if (window === null || this.ignoringMouse === ignore) return
    this.ignoringMouse = ignore
    window.setIgnoreMouseEvents(ignore, { forward: false })
  }

  get ignoring(): boolean {
    return this.ignoringMouse
  }

  /** 聊天输入模式需要短暂获取焦点；退出时立即恢复被动模式。 */
  setFocusable(focusable: boolean): void {
    const window = this.window
    if (window === null) return
    this.focusMode = focusable
    if (focusable) {
      window.focus()
    } else if (window.isFocused()) {
      window.blur()
    }
  }

  get isFocusable(): boolean {
    return this.focusMode
  }

  /** 注册"是否正在交互"的判定，用于避免被动模式把拖动中的焦点抢走。 */
  setInteractionGuard(guard: () => boolean): void {
    this.interactionGuard = guard
  }

  /** 交互结束后交还键盘焦点：被动模式下不长期占用焦点（SPEC 12.1.1）。 */
  releaseFocus(): void {
    if (this.focusMode) return
    if (this.interactionGuard?.() === true) return
    const window = this.window
    if (window === null || window.isDestroyed() || !window.isFocused()) return
    window.blur()
  }

  /** 当前窗口 DIP 外接矩形（以真实 getBounds 为准；B 策略每次 setBounds 后同步）。 */
  get windowDip(): RectDip | null {
    const window = this.window
    if (window === null) return null
    if (this.currentLayout === null) return null
    return this.currentLayout.windowDip
  }

  /** 供验收/日志用的真实窗口矩形（DIP）；不受缓存影响。 */
  actualBounds(): RectDip | null {
    const window = this.window
    if (window === null) return null
    const bounds = window.getBounds()
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
  }

  /**
   * 角色中心（DIP，屏幕坐标）。A 策略不动窗口；B 策略按 moveHz 节流移动。
   *
   * @param immediate 拖动期间传 true：跳过节流，避免窗口跟不上指针把鼠标甩到窗格外。
   */
  applyCharacter(centerDip: Readonly<{ x: number; y: number }>, now: number, immediate = false): void {
    const layout = this.currentLayout
    if (layout === null) return
    if (layout.strategy !== 'B') return
    const target = boundsForCharacter(centerDip, layout)
    if (!immediate) {
      const interval = 1000 / this.options.moveHz
      if (now - this.lastBoundsAt < interval) return
    }
    this.lastBoundsAt = now
    this.applyBounds(target)
  }

  /** 角色在窗口内的局部 DIP 坐标（Renderer 绘制用）。 */
  localCharacter(centerDip: Readonly<{ x: number; y: number }>): { x: number; y: number } {
    return toWindowLocal(centerDip, this.layout.windowDip)
  }

  destroy(): void {
    const window = this.window
    this.window = null
    this.visible = false
    if (window !== null && !window.isDestroyed()) window.destroy()
  }

  private applyBounds(bounds: RectDip): void {
    const window = this.window
    if (window === null) return
    const current = window.getBounds()
    if (current.x === bounds.x && current.y === bounds.y && current.width === bounds.width &&
        current.height === bounds.height) return
    // 仅位置变化时使用 setPosition（SWP_NOSIZE），避免高 DPI 下 setBounds 触发尺寸重算与 DWM 残影。
    if (current.width === bounds.width && current.height === bounds.height) {
      window.setPosition(bounds.x, bounds.y)
    } else {
      window.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height })
    }
    // B 策略：窗口真的移动了，布局里的窗口矩形必须同步，否则快照里的角色局部坐标会漂移。
    const layout = this.currentLayout
    if (layout !== null && layout.strategy === 'B') {
      this.currentLayout = { ...layout, windowDip: bounds }
    }
  }
}

/** B 策略下由角色中心推出的窗口矩形（保持窗口尺寸恒定，避免尺寸抖动）。 */
export function boundsForCharacter(
  centerDip: Readonly<{ x: number; y: number }>,
  layout: WindowLayout,
): RectDip {
  const work = layout.workPx
  const scale = layout.scaleFactor
  const workDip: RectDip = {
    x: work.x / scale,
    y: work.y / scale,
    width: work.width / scale,
    height: work.height / scale,
  }
  const width = layout.windowDip.width
  const height = layout.windowDip.height
  const x = clamp(Math.round(centerDip.x - width / 2), workDip.x, workDip.x + workDip.width - width)
  const y = clamp(Math.round(centerDip.y - height / 2), workDip.y, workDip.y + workDip.height - height)
  return { x, y, width, height }
}

/** Renderer 上报的命中区域到窗口穿透策略的唯一映射点。 */
export function shouldIgnoreMouse(hit: boolean, area: CharacterHitArea): boolean {
  return !(hit && area !== 'none')
}

function rect(value: Electron.Rectangle): RectDip {
  return { x: value.x, y: value.y, width: value.width, height: value.height }
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return value < min ? min : value > max ? max : value
}
