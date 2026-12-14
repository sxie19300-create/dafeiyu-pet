// 调试 overlay：半透明小面板，只在探测参数（--probe / ?probe）下显示。
//
// 只读展示，不参与任何判定；全部用 textContent 更新，4 Hz 节流由 app.ts 控制。
// 面板内容按验收项组织：安全策略、窗口策略、布局 DIP、fps、**渲染档位与帧统计**、
// 命中、视口与 DPR。Phase 2 增加 tier / frames 两行，用来在探测窗口里直接看到
// "静止降帧真的生效了"（idle 18fps + rendered/skipped 比例）。

import type { AppSnapshot, RectDip, RenderTier } from '../shared/contracts.js'
import type { RendererSelftestResult } from './dev-selftest.js'
import { SAFETY_REASON, qunsName } from '../shared/contracts.js'
import { normalStageFor } from '../shared/performance.js'

export type OverlayDiag = Readonly<{
  fps: number
  /** 当前渲染档位（RenderClock 判定）：idle 18 / motion 30 / active 60。 */
  tier: RenderTier
  /** 该档位的目标帧率。 */
  targetFps: number
  /** 累计渲染帧 / 跳过帧（RenderClock 的记账，静止降帧的证据）。 */
  frames: Readonly<{ rendered: number; skipped: number }>
  hit: Readonly<{ hit: boolean; area: string }>
  viewport: Readonly<{ width: number; height: number }>
  devicePixelRatio: number
  /** 最近一次自测结果（探测模式）。 */
  selftest: RendererSelftestResult | null
  /** Alpha Mask 上传状态与 Main 侧实际使用的窗口局部外接矩形。 */
  mask: Readonly<{ status: string; rectDip: RectDip | null }>
  /** 运动引擎状态：moving / settled / still + 当前速度（DIP/s）。 */
  move: string
  /** 当前表演计划（只读）：kind / phase / 本地执行耗时（ms）；无表演为 null。 */
  performance: Readonly<{ kind: string; phase: string; elapsedMs: number }> | null
  /** Renderer 本地执行阶段（如 cuddle/holding、peek/hidden），无表演为 '-'。 */
  localPhase: string
}>

const REASON_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(SAFETY_REASON).map(([name, code]) => [code, name]),
)

const OVERLAY_ID = 'probe-overlay'

/** Main 的 rendererQuery 会在探测模式写入 ?probe=1；这里只认 URL 查询参数。 */
export function probeRequested(search: string): boolean {
  try {
    return new URLSearchParams(search).has('probe')
  } catch {
    return false
  }
}

function formatRect(rect: Readonly<{ x: number; y: number; width: number; height: number }>): string {
  const round = (value: number): string => String(Math.round(value))
  return round(rect.x) + ',' + round(rect.y) + ' ' + round(rect.width) + '×' + round(rect.height)
}

export class DebugOverlay {
  private readonly el: HTMLDivElement = document.createElement('div')
  private readonly values = new Map<string, HTMLSpanElement>()
  private visible = false

  constructor() {
    this.el.id = OVERLAY_ID
    this.el.className = 'probe-overlay'
    this.el.hidden = true
    const title = document.createElement('div')
    title.className = 'probe-overlay-title'
    title.textContent = 'Phase 0.1 · renderer debug'
    this.el.append(title)
    for (const key of [
      'phase',
      'reason',
      'safeStreak',
      'quns',
      'hideCause',
      'strategy',
      'generation',
      'mode',
      'layout',
      'scaleFactor',
      'fps',
      'tier',
      'frames',
      'hit',
      'move',
      'performance',
      'localPhase',
      'cursor',
      'viewport',
      'dpr',
      'mask',
      'maskRectDip',
      'selftest',
    ]) {
      const row = document.createElement('div')
      row.className = 'probe-overlay-row'
      const label = document.createElement('span')
      label.className = 'probe-overlay-key'
      label.textContent = key
      const value = document.createElement('span')
      value.className = 'probe-overlay-value'
      value.textContent = '-'
      row.append(label, value)
      this.el.append(row)
      this.values.set(key, value)
    }
  }

  mount(root: HTMLElement): void {
    root.append(this.el)
  }

  setVisible(visible: boolean): void {
    this.visible = visible
    this.el.hidden = !visible
  }

  get isVisible(): boolean {
    return this.visible
  }

  update(snapshot: AppSnapshot, diag: OverlayDiag): void {
    if (!this.visible) return
    const layout = snapshot.layout
    const safety = snapshot.safety
    this.set('phase', safety.phase + ' / ' + safety.verdict)
    this.set('reason', String(safety.reason) + ' (' + (REASON_NAMES.get(safety.reason) ?? 'unknown') + ')')
    this.set('safeStreak', String(safety.safeStreak) + '/' + String(safety.requiredStreak))
    this.set('quns', String(safety.quns) + ' ' + qunsName(safety.quns))
    this.set('hideCause', safety.hideCause === '' ? '-' : safety.hideCause)
    this.set('strategy', snapshot.strategy + ' @ ' + layout.displayId)
    this.set('generation', String(snapshot.generation) + ' v' + String(snapshot.version))
    this.set('mode', snapshot.mode)
    const moveStage = normalStageFor(layout, snapshot.character.scale ?? 1)
    this.set(
      'layout',
      'win ' + formatRect(layout.windowDip) + ' · move ' + formatRect(moveStage) + ' · chase ' +
        formatRect(layout.chaseDip),
    )
    this.set('scaleFactor', String(layout.scaleFactor))
    this.set('fps', String(Math.round(diag.fps)))
    // "idle 18fps" 这种写法：档位名 + 该档目标帧率，一眼能看出降帧有没有生效。
    this.set('tier', diag.tier + ' ' + String(Math.round(diag.targetFps)) + 'fps')
    this.set('frames', String(diag.frames.rendered) + '/' + String(diag.frames.skipped))
    this.set('hit', diag.hit.hit ? diag.hit.area : 'none')
    this.set('move', diag.move)
    this.set(
      'performance',
      diag.performance === null
        ? '-'
        : diag.performance.kind + '/' + diag.performance.phase + ' · ' + String(Math.round(diag.performance.elapsedMs)) + 'ms',
    )
    this.set('localPhase', diag.localPhase)
    // 只显示聚合空闲时长（来自 Main 的可选 performanceDebug）；绝不显示原始光标坐标。
    const debug = snapshot.performanceDebug
    this.set(
      'cursor',
      debug === null || debug === undefined
        ? '-'
        : 'still ' + String(Math.round(Number.isFinite(debug.cursorStillMs) ? Math.max(0, debug.cursorStillMs) : 0)) +
          'ms · idle ' + (Number.isFinite(debug.idleSeconds) ? Math.max(0, debug.idleSeconds) : 0).toFixed(1) + 's',
    )
    this.set(
      'viewport',
      Math.round(diag.viewport.width) + '×' + Math.round(diag.viewport.height),
    )
    this.set('dpr', String(diag.devicePixelRatio))
    this.set('mask', diag.mask.status)
    this.set(
      'maskRectDip',
      diag.mask.rectDip === null
        ? '-'
        : [diag.mask.rectDip.x, diag.mask.rectDip.y, diag.mask.rectDip.width, diag.mask.rectDip.height]
            .map(value => Math.round(value))
            .join(','),
    )
    this.set(
      'selftest',
      diag.selftest
        ? diag.selftest.id + ' ' + (diag.selftest.ok ? 'PASS' : 'FAIL') + ' · ' + diag.selftest.detail
        : '-',
    )
  }

  dispose(): void {
    this.el.remove()
    this.values.clear()
  }

  private set(key: string, value: string): void {
    const target = this.values.get(key)
    if (target && target.textContent !== value) target.textContent = value
  }
}
