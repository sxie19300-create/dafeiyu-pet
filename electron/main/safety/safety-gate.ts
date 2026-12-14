// 全屏保护策略 B 第三层：fail-closed 安全状态机（Main 唯一显示放行者）。
//
// 设计约束（v1_1.md 第 2.2 节 / SPECIFICATION 第 3.2 节）：
//   - 启动即隐藏，安全计数为 0；任何检测到全屏、未知状态、观察器失联或超时都立即隐藏并清零。
//   - 只有同一稳定布局下连续取得 3 次完整 safe 样本，才允许清除观察器隐藏限制。
//   - Main 是所有显示入口的最终放行者；托盘/热键的手动隐藏优先于一切自动放行。
//   - 本模块是纯逻辑，不接触 Electron、不接触系统 API，可以用固定输入确定性测试。

import type {
  ObserverSample,
  SafetyPhase,
  SafetyReason,
  SafetyStatus,
  SafetyVerdict,
} from '../../../src/shared/contracts.js'
import { SAFETY_REASON, qunsName } from '../../../src/shared/contracts.js'

export type SafetyGateConfig = Readonly<{
  /** 解除观察器隐藏限制所需的连续安全样本数。 */
  requiredStreak: number
  /** 无有效样本即判失联的时长（ms）。 */
  staleAfterMs: number
  /** V1 只允许一个活动屏；其他数量一律隐藏。 */
  requiredScreenCount: number
  /** 多屏策略：single-only（默认，严格单屏）或 primary-anchor（多屏时安全锚定主屏，全屏仍 fail-closed）。 */
  multiDisplayMode?: 'single-only' | 'primary-anchor'
}>

export const DEFAULT_SAFETY_CONFIG: SafetyGateConfig = {
  requiredStreak: 3,
  staleAfterMs: 1200,
  requiredScreenCount: 1,
  multiDisplayMode: 'single-only',
}

/** 用户层（托盘 / 全局热键）请求的覆盖状态。 */
export type ManualOverride = 'none' | 'hidden' | 'paused'

type EvaluateInput = Readonly<{
  sample: ObserverSample | null
  now: number
  /** 当前布局代次；与 sample.layout 共同决定布局是否稳定。 */
  expectedLayoutGeneration: number
  observerConnected: boolean
}>

export class SafetyGate {
  private readonly config: SafetyGateConfig
  private phase: SafetyPhase = 'hidden-unsafe'
  private verdict: SafetyVerdict = 'unknown'
  private reason: SafetyReason = SAFETY_REASON.none
  private streak = 0
  private stableLayout: string | null = null
  private lastSampleAt = 0
  private lastHideAt = 0
  private hideCause = 'startup'
  private manual: ManualOverride = 'none'
  private lastKnown: ObserverSample | null = null

  constructor(config: SafetyGateConfig = DEFAULT_SAFETY_CONFIG) {
    this.config = config
  }

  /** 事件驱动的评估入口；`sample` 为 null 表示本轮没有新样本（仅做超时检查）。 */
  evaluate(input: EvaluateInput): SafetyStatus {
    const now = input.now
    if (!input.observerConnected) return this.hide(SAFETY_REASON.identity, now, 'observer-disconnected')

    const sample = input.sample
    if (sample === null) {
      if (this.lastSampleAt === 0) return this.hide(SAFETY_REASON.identity, now, 'no-sample')
      if (now - this.lastSampleAt > this.config.staleAfterMs) {
        return this.hide(SAFETY_REASON.geometry, now, 'sample-stale')
      }
      return this.status()
    }

    this.lastSampleAt = now
    this.lastKnown = sample

    if (!sample.ok) {
      const reason = reasonFromSample(sample.reason)
      return this.hide(reason, now, `sample-invalid:${sample.reason ?? 'unknown'}`)
    }

    // 第一层：系统级全屏 / 演示 / 锁屏状态。
    if (!qunsIsSafe(sample.quns)) {
      return this.hide(SAFETY_REASON.scope, now, `quns:${qunsName(sample.quns)}`)
    }

    // 拓扑校验：single-only 要求严格单屏；primary-anchor 允许 ≥1 屏且必须存在唯一明确主屏。
    const topologyValid =
      this.config.multiDisplayMode === 'primary-anchor'
        ? sample.screenCount >= 1 &&
          sample.screens.length === sample.screenCount &&
          sample.screens.some(s => s.primary)
        : sample.screenCount === this.config.requiredScreenCount &&
          sample.screens.length === sample.screenCount
    if (!topologyValid) {
      return this.hide(SAFETY_REASON.topology, now, `screens:${sample.screenCount}`)
    }
    if (sample.layout.length === 0) {
      return this.hide(SAFETY_REASON.enumeration, now, 'layout-empty')
    }
    if (input.expectedLayoutGeneration <= 0) {
      return this.hide(SAFETY_REASON.topology, now, 'layout-generation-invalid')
    }

    // 第二层：前台窗口几何判定。已知自有窗口与 Shell 窗口不算全屏。
    const fg = sample.fg
    if (fg === null) {
      // 无前台窗口（例如用户切到安全桌面）。无法证明安全，保持隐藏。
      return this.hide(SAFETY_REASON.identity, now, 'foreground-null')
    }
    if (fg.fullscreen || sample.fgFullscreen) {
      return this.hide(SAFETY_REASON.scope, now, `foreground-fullscreen:${fg.class || 'unknown'}`)
    }
    let reason: SafetyReason = SAFETY_REASON.none
    if (fg.cloaked !== 0) reason = pickReason(reason, SAFETY_REASON.dwm)
    if (fg.monitor === null || fg.frame === null) reason = pickReason(reason, SAFETY_REASON.geometry)
    if (reason !== SAFETY_REASON.none) {
      return this.hide(reason, now, `foreground:${fg.class || 'unknown'}`)
    }

    // 布局稳定性：同一 layout 才算连续安全样本。
    if (this.stableLayout !== sample.layout) {
      this.stableLayout = sample.layout
      this.streak = 0
    }

    this.verdict = 'safe'
    this.reason = SAFETY_REASON.none
    if (this.streak < this.config.requiredStreak) this.streak += 1

    if (this.manual === 'paused') {
      this.phase = 'paused'
      return this.status()
    }
    if (this.manual === 'hidden') {
      this.phase = 'hidden-manual'
      return this.status()
    }
    this.phase = this.streak >= this.config.requiredStreak ? 'shown' : 'pending-safe'
    return this.status()
  }

  /** 用户手动隐藏（托盘 / 全局热键）。任何后续自动放行都不得覆盖。 */
  hideManually(now: number): SafetyStatus {
    if (this.manual !== 'paused') this.manual = 'hidden'
    this.streak = 0
    return this.hide(SAFETY_REASON.none, now, 'manual-hide')
  }

  /** 用户暂停自主生活。 */
  pause(now: number): SafetyStatus {
    this.manual = 'paused'
    this.streak = 0
    return this.hide(SAFETY_REASON.none, now, 'manual-pause')
  }

  /** 用户解除手动隐藏 / 暂停：重新从 0 开始累计安全样本。 */
  resume(now: number): SafetyStatus {
    this.manual = 'none'
    this.streak = 0
    this.stableLayout = null
    return this.hide(SAFETY_REASON.none, now, 'manual-resume')
  }

  /** 布局代次变化后重新计数。 */
  invalidateLayout(now: number): SafetyStatus {
    this.streak = 0
    this.stableLayout = null
    return this.hide(SAFETY_REASON.topology, now, 'layout-changed')
  }

  get manualOverride(): ManualOverride {
    return this.manual
  }

  get lastSample(): ObserverSample | null {
    return this.lastKnown
  }

  status(): SafetyStatus {
    return {
      phase: this.phase,
      verdict: this.verdict,
      reason: this.reason,
      safeStreak: this.streak,
      requiredStreak: this.config.requiredStreak,
      layout: this.stableLayout ?? '',
      screenCount: this.lastKnown?.screenCount ?? -1,
      observerConnected: this.lastSampleAt > 0,
      quns: this.lastKnown?.quns ?? -1,
      lastSampleAt: this.lastSampleAt,
      lastHideAt: this.lastHideAt,
      hideCause: this.hideCause,
    }
  }

  /** Main 最终放行条件之一：只有在 shown 阶段才允许渲染器显示。 */
  get allowsVisible(): boolean {
    return this.phase === 'shown'
  }

  private hide(reason: SafetyReason, now: number, cause: string): SafetyStatus {
    this.streak = 0
    this.verdict = reason === SAFETY_REASON.none ? 'unknown' : 'candidate'
    this.reason = reason
    this.hideCause = cause
    this.lastHideAt = now
    this.phase = this.manual === 'paused'
      ? 'paused'
      : this.manual === 'hidden'
        ? 'hidden-manual'
        : 'hidden-unsafe'
    return this.status()
  }
}

/** QUNS_ACCEPTS_NOTIFICATIONS(5) 与 QUNS_QUIET_TIME(6) 之外一律按不安全处理。 */
export function qunsIsSafe(state: number): boolean {
  return state === 5 || state === 6
}

function pickReason(current: SafetyReason, next: SafetyReason): SafetyReason {
  if (current === SAFETY_REASON.none) return next
  return next < current ? next : current
}

function reasonFromSample(code: string | undefined): SafetyReason {
  switch (code) {
    case 'quns': return SAFETY_REASON.scope
    case 'screens': return SAFETY_REASON.enumeration
    case 'foreground': return SAFETY_REASON.identity
    default: return SAFETY_REASON.capacity
  }
}
