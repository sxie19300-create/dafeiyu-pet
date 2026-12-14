// Main 侧唯一表演状态表（SPEC 9.6 / ADR-004）。
//
// 职责边界：
// - 不依赖 Electron / DOM / Date.now / Math.random：所有时间、可见性、交互模式、系统空闲等
//   都从 tick 输入注入，决策可完全重放测试。
// - 只产出离散事件（start / phase / clear），不碰窗口、命中、气泡或快照；这些都是 Main 收到
//   事件后的副作用。tumble 生命周期从阶段 A 的 app-main 逻辑等价迁移到这里。
// - 同一时刻只存在一个当前计划；tick 先处理当前计划，若被清除，再按"窥边优先于抱鼠标"尝试准入。
//   因此 cuddle 达到窥边空闲阈值时，同一次 tick 会依次给出 clear('idle-hide') 与 start(peek)。

import type {
  ActivityProfileMode,
  BehaviorState,
  CharacterPerformance,
  CuddlePerformance,
  DropSeverity,
  InteractionMode,
  PeekPerformance,
  PeekPhase,
  PerformanceSide,
  Point,
  WindowLayout,
} from '../../../../src/shared/contracts.js'
import type { CursorStillSample } from '../../input/cursor-still-tracker.js'
import {
  CUDDLE_GEOMETRY,
  PEEK_GEOMETRY,
  chooseCuddleTarget,
  isPerformanceSide,
  normalStageFor,
  tumbleDurationMs,
  workAreaDipFromLayout,
} from '../../../../src/shared/performance.js'

export type PerformanceTiming = Readonly<{
  /** 光标连续静止达到该时长才允许抱鼠标。 */
  cuddleStillMs: number
  /** 最近至少这么久没有系统输入（键盘/鼠标）才允许抱鼠标。 */
  cuddleInputQuietMs: number
  /** 上一次 cuddle 结束/清除后到下一次允许启动的冷却。 */
  cuddleCooldownMs: number
  cuddleDurationMs: number
  /** 系统空闲达到该时长才允许窥边；cuddle 进行中达到它则先结束 cuddle 再尝试窥边。 */
  peekIdleMs: number
  /** 上一次 peek 结束/清除后到下一次允许启动的冷却。 */
  peekCooldownMs: number
  /** approach 阶段等待 Renderer 到达的最长时间，超时转入 retreat。 */
  peekApproachTimeoutMs: number
  /** retreat 阶段等待 Renderer 撤回的最长时间，超时直接清除。 */
  peekRetreatTimeoutMs: number
}>

/** 生产默认值（与 ADR-004 一致；窥边/抱鼠标几何常量仍是唯一来源）。 */
export const DEFAULT_PERFORMANCE_TIMING: PerformanceTiming = Object.freeze({
  cuddleStillMs: 8_000,
  cuddleInputQuietMs: 1_000,
  cuddleCooldownMs: 60_000,
  cuddleDurationMs: CUDDLE_GEOMETRY.durationMs,
  peekIdleMs: PEEK_GEOMETRY.idleThresholdMs,
  peekCooldownMs: PEEK_GEOMETRY.cooldownMs,
  peekApproachTimeoutMs: PEEK_GEOMETRY.approachTimeoutMs,
  peekRetreatTimeoutMs: PEEK_GEOMETRY.retreatTimeoutMs,
})

/** 仅 `--performance-dev=fast` 启用的开发阈值；生产默认值不受它影响。 */
export const FAST_DEV_PERFORMANCE_TIMING: PerformanceTiming = Object.freeze({
  cuddleStillMs: 1_500,
  cuddleInputQuietMs: 600,
  cuddleCooldownMs: 3_000,
  cuddleDurationMs: 9_000,
  // 仅验收用更短的静默窗口，减少真实桌面用户输入打断自动验收的概率；生产仍为 120s。
  peekIdleMs: 5_000,
  peekCooldownMs: 3_000,
  peekApproachTimeoutMs: 4_000,
  peekRetreatTimeoutMs: 2_000,
})

export type PerformanceDirectorTick = Readonly<{
  nowMs: number
  generation: number
  /** 窗口已显示且 gate.allowsVisible 且 renderer 可用。 */
  visible: boolean
  mode: InteractionMode
  contextMenuOpen: boolean
  hasBubble: boolean
  activityMode: ActivityProfileMode
  /** 设置：主动互动（抱鼠标）。 */
  proactiveEnabled: boolean
  /** 设置：长时间空闲躲藏。 */
  idleHideEnabled: boolean
  idlePerceptionEnabled: boolean
  /** 实时系统空闲秒数，关闭感知时传 0。 */
  idleSeconds: number
  behavior: BehaviorState
  /** 屏幕 DIP。 */
  cursor: Point | null
  cursorStill: CursorStillSample | null
  /** 当前权威角色中心屏幕 DIP。 */
  character: Point
  layout: WindowLayout
  /** 角色显示缩放（0.75–1.5，缺省 1）；只影响抱鼠标目标的安全偏移。 */
  characterScale?: number
  probeOrFrozen: boolean
}>

export type PerformanceDirectorEvent =
  | Readonly<{ type: 'start'; plan: CharacterPerformance }>
  | Readonly<{ type: 'phase'; plan: PeekPerformance; from: 'approach' | 'hidden'; to: 'hidden' | 'retreat'; reason: string }>
  | Readonly<{ type: 'clear'; previous: CharacterPerformance; reason: string }>

const TIMING_KEYS: readonly (keyof PerformanceTiming)[] = Object.freeze([
  'cuddleStillMs',
  'cuddleInputQuietMs',
  'cuddleCooldownMs',
  'cuddleDurationMs',
  'peekIdleMs',
  'peekCooldownMs',
  'peekApproachTimeoutMs',
  'peekRetreatTimeoutMs',
])

/** 部分覆盖：只接受有限且 >= 0 的数字，其余（NaN/Infinity/负数/非数字）回退默认值。 */
function normalizeTiming(partial?: Partial<PerformanceTiming>): PerformanceTiming {
  const next: { -readonly [K in keyof PerformanceTiming]: number } = { ...DEFAULT_PERFORMANCE_TIMING }
  if (partial !== undefined) {
    for (const key of TIMING_KEYS) {
      const value = partial[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) next[key] = value
    }
  }
  return Object.freeze(next)
}

/** 系统空闲秒数 → 毫秒；坏值/负值按 0 处理（不触发空闲类表演）。 */
function idleMsOf(idleSeconds: number): number {
  return Number.isFinite(idleSeconds) && idleSeconds > 0 ? idleSeconds * 1000 : 0
}

function freezePeek(id: number, phase: PeekPhase, side: PerformanceSide): PeekPerformance {
  return Object.freeze({ id, kind: 'peek', phase, side })
}

export class PerformanceDirector {
  private readonly timingConfig: PerformanceTiming
  private currentPlan: CharacterPerformance | null = null
  private lastPerformanceId = 0
  /** tumble / cuddle 的启动时刻。 */
  private performanceStartedAtMs = 0
  /** peek 当前 phase 的开始时刻（approach 启动、arrived 切 hidden、wake 切 retreat 时重置）。 */
  private phaseStartedAtMs = 0
  /** 冷却起点：上一次对应表演结束/被清除的时刻；null 表示尚未结束过（无冷却）。 */
  private lastCuddleEndedAtMs: number | null = null
  private lastPeekEndedAtMs: number | null = null
  /** 上一次成功启动 cuddle 时的 CursorStillSample.restEpoch；用于同一连续静止时段只抱一次。 */
  private lastCuddledEpoch: number | null = null
  /** 上一次窥边选择的侧；平局时取它的反侧。构造参数可预置。 */
  private lastPeekSide: PerformanceSide | null = null

  constructor(timing?: Partial<PerformanceTiming>, options?: { lastPeekSide?: PerformanceSide }) {
    this.timingConfig = normalizeTiming(timing)
    if (options !== undefined && isPerformanceSide(options.lastPeekSide)) {
      this.lastPeekSide = options.lastPeekSide
    }
  }

  get current(): CharacterPerformance | null {
    return this.currentPlan
  }

  get timing(): PerformanceTiming {
    return this.timingConfig
  }

  /**
   * 由落地事件启动 tumble。仅 eligible 且当前没有表演时允许；是否 eligible（可见/模式/探测冻结）
   * 由 Main 在调用前判定。tumble 不读写 cuddle/peek 冷却，也不改动 lastCuddledEpoch。
   */
  beginTumble(nowMs: number, severity: DropSeverity, direction: -1 | 1, eligible: boolean): CharacterPerformance | null {
    if (!eligible || !Number.isFinite(nowMs) || this.currentPlan !== null) return null
    const plan: CharacterPerformance = Object.freeze({
      id: this.allocateId(),
      kind: 'tumble',
      severity,
      direction,
      durationMs: tumbleDurationMs(severity),
    })
    this.currentPlan = plan
    this.performanceStartedAtMs = nowMs
    this.phaseStartedAtMs = 0
    return plan
  }

  /**
   * 推进一步。返回值按发生顺序排列：最多是一个 clear（或 phase）之后再跟一个 start。
   * 相同状态重复调用不会重复触发（admission 的冷却/epoch/条件保证幂等）。
   *
   * input.generation 只作 Main 诊断/未来扩展用，不参与本状态表的判断。
   */
  tick(input: PerformanceDirectorTick): PerformanceDirectorEvent[] {
    const events: PerformanceDirectorEvent[] = []
    const nowMs = input.nowMs
    if (!Number.isFinite(nowMs)) return events

    const plan = this.currentPlan
    if (plan !== null) {
      if (plan.kind === 'tumble') this.tickTumble(input, nowMs, events)
      else if (plan.kind === 'cuddle') this.tickCuddle(input, nowMs, events)
      else this.tickPeek(input, nowMs, events)
    }

    // 当前计划在本 tick 被清除时，同一 tick 尝试准入：窥边优先于抱鼠标。
    // （cuddle idle-hide → peek 的联动、tumble 到期后的普通准入都走这里。）
    if (this.currentPlan === null) {
      const started = this.admit(input, nowMs)
      if (started !== null) events.push(Object.freeze({ type: 'start' as const, plan: started }))
    }
    return events
  }

  /**
   * 把 peek 的 approach/hidden 转入 retreat（用户召回、输入、超时、设置关闭）。
   * 不记录冷却（等 Renderer 回报或 retreat 超时真正结束）。retreat 或非 peek 时返回 null（幂等）。
   */
  wake(nowMs: number, reason: string): PerformanceDirectorEvent | null {
    const plan = this.currentPlan
    if (plan === null || plan.kind !== 'peek' || !Number.isFinite(nowMs)) return null
    if (plan.phase === 'retreat') return null
    const previousPhase: 'approach' | 'hidden' = plan.phase
    const next = freezePeek(plan.id, 'retreat', plan.side)
    this.currentPlan = next
    this.phaseStartedAtMs = nowMs
    return Object.freeze({ type: 'phase' as const, plan: next, from: previousPhase, to: 'retreat' as const, reason })
  }

  /** Renderer 回报已到达边缘：只在 peek approach 且 id 匹配时切到 hidden。 */
  handlePeekArrived(nowMs: number, id: number): PerformanceDirectorEvent | null {
    const plan = this.currentPlan
    if (plan === null || plan.kind !== 'peek' || plan.phase !== 'approach' || plan.id !== id) return null
    if (!Number.isFinite(nowMs)) return null
    const next = freezePeek(plan.id, 'hidden', plan.side)
    this.currentPlan = next
    this.phaseStartedAtMs = nowMs
    return Object.freeze({ type: 'phase' as const, plan: next, from: 'approach' as const, to: 'hidden' as const, reason: 'arrived' })
  }

  /** Renderer 回报已撤回：只在 peek retreat 且 id 匹配时清空，并从 nowMs 起算 peek 冷却。 */
  handlePeekRetreated(nowMs: number, id: number): PerformanceDirectorEvent | null {
    const plan = this.currentPlan
    if (plan === null || plan.kind !== 'peek' || plan.phase !== 'retreat' || plan.id !== id) return null
    if (!Number.isFinite(nowMs)) return null
    return this.finishCurrent(nowMs, 'retreated')
  }

  /**
   * Main 的用户操作/托盘召回等立即清空当前表演；对应冷却从 nowMs 起算（tumble 无冷却）。
   * 没有当前表演返回 null。非有限 nowMs 仍会清空，但不会用坏时间污染冷却起点。
   */
  clear(nowMs: number, reason: string): PerformanceDirectorEvent | null {
    return this.finishCurrent(nowMs, reason)
  }

  // ------------------------------------------------------------ 当前计划的逐帧推进

  private tickTumble(input: PerformanceDirectorTick, nowMs: number, events: PerformanceDirectorEvent[]): void {
    const plan = this.currentPlan
    if (plan === null || plan.kind !== 'tumble') return
    const blocked = this.blockedReason(input)
    if (blocked !== null) {
      this.pushClear(events, nowMs, blocked)
      return
    }
    // 阶段 A 语义：tumble 只在到时/交互模式/不可见时结束；光标移动、气泡、安静档、行为、空闲都不打断。
    if (nowMs - this.performanceStartedAtMs >= plan.durationMs) {
      this.pushClear(events, nowMs, 'expired')
    }
  }

  private tickCuddle(input: PerformanceDirectorTick, nowMs: number, events: PerformanceDirectorEvent[]): void {
    const plan = this.currentPlan
    if (plan === null || plan.kind !== 'cuddle') return

    const blocked = this.blockedReason(input)
    if (blocked !== null) {
      this.pushClear(events, nowMs, blocked)
      return
    }
    if (input.activityMode === 'quiet' || !input.proactiveEnabled) {
      this.pushClear(events, nowMs, 'setting')
      return
    }
    if (input.cursorStill === null || input.cursorStill.moved) {
      this.pushClear(events, nowMs, 'cursor-moved')
      return
    }
    const idleMs = idleMsOf(input.idleSeconds)
    if (idleMs < this.timingConfig.cuddleInputQuietMs) {
      this.pushClear(events, nowMs, 'user-input')
      return
    }
    if (nowMs - this.performanceStartedAtMs >= plan.durationMs) {
      this.pushClear(events, nowMs, 'expired')
      return
    }
    // 空闲达到窥边阈值：先结束 cuddle（记冷却），随后 tick 的准入阶段会尝试启动 peek。
    if (idleMs >= this.timingConfig.peekIdleMs) {
      this.pushClear(events, nowMs, 'idle-hide')
    }
  }

  private tickPeek(input: PerformanceDirectorTick, nowMs: number, events: PerformanceDirectorEvent[]): void {
    const plan = this.currentPlan
    if (plan === null || plan.kind !== 'peek') return

    const blocked = this.blockedReason(input)
    if (blocked !== null) {
      this.pushClear(events, nowMs, blocked)
      return
    }
    const settingsOff = !input.idlePerceptionEnabled || !input.idleHideEnabled
    if (plan.phase === 'retreat') {
      // retreat 不再因用户输入/设置关闭/quiet 而唤醒或清除：等 Renderer 回报或超时兜底。
      if (nowMs - this.phaseStartedAtMs >= this.timingConfig.peekRetreatTimeoutMs) {
        this.pushClear(events, nowMs, 'retreat-timeout')
      }
      return
    }
    // approach / hidden：设置被关闭时统一唤醒为 retreat。
    if (settingsOff) {
      this.pushWake(events, nowMs, 'setting')
      return
    }
    const idleMs = idleMsOf(input.idleSeconds)
    if (plan.phase === 'approach') {
      // 用户回来（光标移动或系统空闲跌破阈值）优先于到达超时。
      if (input.cursorStill?.moved === true || idleMs < this.timingConfig.peekIdleMs) {
        this.pushWake(events, nowMs, 'user-input')
      } else if (nowMs - this.phaseStartedAtMs >= this.timingConfig.peekApproachTimeoutMs) {
        this.pushWake(events, nowMs, 'approach-timeout')
      }
      return
    }
    // hidden：没有到时期限，只等用户返回或设置关闭；重试超时由 Renderer 的 approach 负责。
    if (input.cursorStill?.moved === true || idleMs < this.timingConfig.peekIdleMs) {
      this.pushWake(events, nowMs, 'user-return')
    }
  }

  // ------------------------------------------------------------ 准入

  private admit(input: PerformanceDirectorTick, nowMs: number): CharacterPerformance | null {
    // 两种表演共同的硬性门槛：不可见/探测冻结/非默认交互模式/菜单/气泡时一律不准入。
    if (!input.visible || input.mode !== 'none' || input.contextMenuOpen || input.probeOrFrozen || input.hasBubble) {
      return null
    }
    // peek 优先于 cuddle；idle 阈值互斥（cuddle 要求 idle < peekIdleMs），这里只是显式排序。
    const peek = this.tryStartPeek(input, nowMs)
    if (peek !== null) return peek
    return this.tryStartCuddle(input, nowMs)
  }

  private tryStartPeek(input: PerformanceDirectorTick, nowMs: number): PeekPerformance | null {
    if (!input.idlePerceptionEnabled || !input.idleHideEnabled) return null
    if (input.behavior === 'sleep') return null
    // 安静档/关闭主动抱鼠标不影响窥边：长时间空闲躲藏是独立设置。
    if (idleMsOf(input.idleSeconds) < this.timingConfig.peekIdleMs) return null
    if (this.lastPeekEndedAtMs !== null && nowMs - this.lastPeekEndedAtMs < this.timingConfig.peekCooldownMs) return null

    const side = this.choosePeekSide(input)
    const plan = freezePeek(this.allocateId(), 'approach', side)
    this.currentPlan = plan
    this.performanceStartedAtMs = 0
    this.phaseStartedAtMs = nowMs
    this.lastPeekSide = side
    return plan
  }

  private tryStartCuddle(input: PerformanceDirectorTick, nowMs: number): CuddlePerformance | null {
    if (input.activityMode === 'quiet' || !input.proactiveEnabled) return null
    if (!input.idlePerceptionEnabled) return null
    if (input.behavior === 'sleep') return null
    const cursor = input.cursor
    const still = input.cursorStill
    if (cursor === null || still === null) return null
    if (still.isTracking === false) return null
    if (!Number.isFinite(still.stillMs) || !Number.isFinite(still.restEpoch)) return null
    if (still.stillMs < this.timingConfig.cuddleStillMs) return null
    const idleMs = idleMsOf(input.idleSeconds)
    if (idleMs < this.timingConfig.cuddleInputQuietMs) return null
    if (idleMs >= this.timingConfig.peekIdleMs) return null
    if (this.lastCuddledEpoch !== null && still.restEpoch === this.lastCuddledEpoch) return null
    if (this.lastCuddleEndedAtMs !== null && nowMs - this.lastCuddleEndedAtMs < this.timingConfig.cuddleCooldownMs) return null

    // 贴贴目标必须与 Renderer 同源：随角色显示缩放增大水平偏移，避免放大后身体压住光标热点。
    const characterScale = input.characterScale ?? 1
    const target = chooseCuddleTarget(cursor, normalStageFor(input.layout, characterScale), undefined, characterScale)
    if (target === null) return null

    const plan: CuddlePerformance = Object.freeze({
      id: this.allocateId(),
      kind: 'cuddle' as const,
      // 光标在启动时锁定并取整；抱持期间不随后续光标抖动改写。
      cursor: Object.freeze({ x: Math.round(cursor.x), y: Math.round(cursor.y) }),
      side: target.side,
      durationMs: this.timingConfig.cuddleDurationMs,
    })
    this.currentPlan = plan
    this.performanceStartedAtMs = nowMs
    this.phaseStartedAtMs = 0
    // 启动时即记录，防止同一连续静止时段在清除后再次触发（即使冷却很短暂）。
    this.lastCuddledEpoch = still.restEpoch
    return plan
  }

  private choosePeekSide(input: PerformanceDirectorTick): PerformanceSide {
    const work = workAreaDipFromLayout(input.layout)
    const centerX = work.x + work.width / 2
    const x = input.character.x
    if (x < centerX) return 'left'
    if (x > centerX) return 'right'
    // 恰好位于中线上（或坏输入无法比较）：交替上次一侧；没有历史时确定性取左侧。
    return this.lastPeekSide === 'left' ? 'right' : 'left'
  }

  // ------------------------------------------------------------ 内部工具

  private allocateId(): number {
    this.lastPerformanceId += 1
    return this.lastPerformanceId
  }

  /** 可见性/交互模式/菜单/探测冻结的统一清除原因与优先级（hidden > mode > menu > probe）。 */
  private blockedReason(input: PerformanceDirectorTick): string | null {
    if (!input.visible) return 'hidden'
    if (input.mode !== 'none') return 'mode'
    if (input.contextMenuOpen) return 'menu'
    if (input.probeOrFrozen) return 'probe'
    return null
  }

  private finishCurrent(nowMs: number, reason: string): PerformanceDirectorEvent | null {
    const previous = this.currentPlan
    if (previous === null) return null
    this.currentPlan = null
    this.performanceStartedAtMs = 0
    this.phaseStartedAtMs = 0
    // 冷却从结束/清除时刻起算；tumble 不改冷却。坏时间不写入冷却，避免 NaN 永久卡死准入。
    if (Number.isFinite(nowMs)) {
      if (previous.kind === 'cuddle') this.lastCuddleEndedAtMs = nowMs
      else if (previous.kind === 'peek') this.lastPeekEndedAtMs = nowMs
    }
    return Object.freeze({ type: 'clear' as const, previous, reason })
  }

  private pushClear(events: PerformanceDirectorEvent[], nowMs: number, reason: string): void {
    const event = this.finishCurrent(nowMs, reason)
    if (event !== null) events.push(event)
  }

  private pushWake(events: PerformanceDirectorEvent[], nowMs: number, reason: string): void {
    const event = this.wake(nowMs, reason)
    if (event !== null) events.push(event)
  }
}
