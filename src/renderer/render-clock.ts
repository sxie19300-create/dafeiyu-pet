// 渲染节流（SPECIFICATION 7.1 Render Clock 与 17 章"静止状态必须降低渲染频率"）。
//
// 这里是 app.ts 手写三档降帧逻辑的纯逻辑抽取，目标是把"档位判定 + 跳帧"从
// requestAnimationFrame 回调里剥离出来，做到：
// - 不读 Date.now()/performance.now()：nowMs 全部由调用方（rAF 时间戳）注入；
// - 不依赖 DOM/electron：可在纯 Node 下用假的 rAF 时间序列单测；
// - 确定性：同一输入序列得到同一输出序列，便于回归与性能验收；
// - 与 Simulation Clock 严格分离（7.1）：本模块只决定"画不画/画多快"，
//   不推进任何模拟时间，也不产生权威状态。
//
// 三档语义：
// - active：拖动/输入/气泡/指针交互后的短窗口内 → 60 FPS；
// - motion：目标位置在动（本帧与上一帧的目标位移超过阈值）→ 30 FPS；
// - idle：完全静止 → 18 FPS（静止降帧，空闲 CPU 目标 <2%）。
//
// 为什么用"逐 tick 目标位移"而不是"插值剩余差距"：
// 剩余差距是累积量，缓慢移动时会一直大于阈值，档位永远降不下来；
// 逐 tick 位移才是"这一瞬间角色在不在动"，两者比值稳定，档位不会随距离漂移。

import type { RenderClockConfig, RenderTier } from '../shared/contracts.js'

export type RenderClockInput = Readonly<{
  /** 本帧 rAF 时间戳（ms）。 */
  nowMs: number
  /** 角色本帧目标位置（窗口局部 DIP）；用于判断"是否在运动"。 */
  targetX: number
  targetY: number
  /** 最近一次用户交互时刻（ms）；初始值请传 Number.NEGATIVE_INFINITY。 */
  lastInteractionAtMs: number
  /** 是否在拖动/输入等强制活跃状态（跳过运动判定直接 60 FPS）。 */
  forcedActive: boolean
  /** 显式运动语义标志：消除跳帧期间 clockTarget 停滞误跌 idle 的缺陷。 */
  isMoving?: boolean
  /** 显式睡眠语义标志：非活跃且静止睡眠时降至 sleepFps（6 FPS）。 */
  isSleeping?: boolean
}>

export type RenderTick = Readonly<{
  /** 本帧是否应该真正绘制；false 表示被节流跳过。 */
  shouldRender: boolean
  /** 本帧判定的档位。 */
  tier: RenderTier
  /** 该档位目标帧率。 */
  targetFps: number
  /**
   * 距上一次"真正渲染"的实际间隔（ms），有限且 0..1000。
   * 跳帧期间它就是累计间隔——动画必须用它，不能假设 dt = 1000/fps。
   * 首帧没有历史，返回 0。
   */
  dtMs: number
  /** 自上次真正渲染以来被跳过的帧数（本帧为渲染帧时 = 这轮跳帧的总数）。 */
  droppedFrames: number
}>

/**
 * 冻结的默认阈值（与 app.ts 现状一致，便于主代理逐项复核）：
 * - 18/30/60 FPS 三档；
 * - 0.35 DIP 位移阈值：小于 0.35 DIP/帧的抖动（亚像素、快照量化噪声）不算运动；
 * - 400ms 交互窗口：指针事件后保持 60 FPS，避免"刚摸完就掉帧"的观感。
 */
export const DEFAULT_RENDER_CLOCK_CONFIG: RenderClockConfig = {
  sleepFps: 6,
  idleFps: 18,
  motionFps: 30,
  activeFps: 60,
  motionEpsilonDip: 0.35,
  activeWindowMs: 400,
}

/** 判"到点"的容差（ms）：rAF 时间戳与浮点除法的抖动不能把刚好到点判成未到点。 */
const INTERVAL_TOLERANCE_MS = 0.5

/** dtMs 上限（ms）：与 app/puppet 的 dt clamp 一致，挂起恢复后不让动画一次跳太远。 */
const MAX_DT_MS = 1000

/** targetFps 夹取范围：0 会让间隔变无穷，>240 没有意义且会掩盖配置错误。 */
const MAX_FPS = 240

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function fpsOr(value: number | undefined, fallback: number): number {
  const resolved = finiteOr(value ?? fallback, fallback)
  return resolved > 0 ? Math.min(resolved, MAX_FPS) : fallback
}

/** 部分配置 → 完整配置：坏值逐项回退默认，避免一个错配置让整个渲染循环停摆。 */
function resolveConfig(config: Partial<RenderClockConfig> | undefined): RenderClockConfig {
  const source = config ?? {}
  return {
    sleepFps: fpsOr(source.sleepFps, DEFAULT_RENDER_CLOCK_CONFIG.sleepFps ?? 6),
    idleFps: fpsOr(source.idleFps, DEFAULT_RENDER_CLOCK_CONFIG.idleFps),
    motionFps: fpsOr(source.motionFps, DEFAULT_RENDER_CLOCK_CONFIG.motionFps),
    activeFps: fpsOr(source.activeFps, DEFAULT_RENDER_CLOCK_CONFIG.activeFps),
    motionEpsilonDip: Math.max(
      0,
      finiteOr(source.motionEpsilonDip ?? DEFAULT_RENDER_CLOCK_CONFIG.motionEpsilonDip, DEFAULT_RENDER_CLOCK_CONFIG.motionEpsilonDip),
    ),
    activeWindowMs: Math.max(
      0,
      finiteOr(source.activeWindowMs ?? DEFAULT_RENDER_CLOCK_CONFIG.activeWindowMs, DEFAULT_RENDER_CLOCK_CONFIG.activeWindowMs),
    ),
  }
}

function fpsForTier(tier: RenderTier, config: RenderClockConfig): number {
  if (tier === 'active') return config.activeFps
  if (tier === 'motion') return config.motionFps
  if (tier === 'sleep') return config.sleepFps ?? 6
  return config.idleFps
}

export class RenderClock {
  private readonly resolved: RenderClockConfig

  /** 上一次 tick 的时间（单调化后的值）；null = 还没有过 tick。 */
  private lastNowMs: number | null = null
  /** 上一次真正渲染的时刻；null = 还没渲染过（首帧）。 */
  private lastRenderAtMs: number | null = null
  /** 上一次 tick 的目标位置，用于算"逐 tick 位移"。 */
  private lastTargetX: number | null = null
  private lastTargetY: number | null = null

  private currentTier: RenderTier = 'idle'
  private rendered = 0
  private skipped = 0
  /** 当前这轮跳帧里已经跳过的帧数（渲染后清零）。 */
  private skippedSinceRender = 0

  constructor(config?: Partial<RenderClockConfig>) {
    this.resolved = resolveConfig(config)
  }

  get tier(): RenderTier {
    return this.currentTier
  }

  get framesRendered(): number {
    return this.rendered
  }

  get framesSkipped(): number {
    return this.skipped
  }

  /** 返回生效配置（副本）：app.ts 的 overlay/遥测要显示真实档位阈值。 */
  get config(): RenderClockConfig {
    return { ...this.resolved }
  }

  /**
   * 每帧调用一次（由 rAF 驱动）。
   *
   * 返回值是"本帧该不该画"的唯一权威：调用方先判断 shouldRender，
   * 为 false 就直接 return，不做任何插值/写 DOM——这样跳帧才真的省 CPU。
   */
  tick(input: RenderClockInput): RenderTick {
    const config = this.resolved

    // ---- 时间单调化：时钟回跳（时间戳被重置/两次 tick 乱序）时不产生负 dt。
    // 把 now 钉在历史最大值上：回跳期间所有帧都判为"未到间隔"（不渲染），
    // 等真实时间追上来后自然恢复；不会出现负 dt、也不会把回跳误判成"巨大间隔"。
    const rawNow = Number.isFinite(input.nowMs)
      ? input.nowMs
      : this.lastNowMs ?? 0
    const now = this.lastNowMs === null ? rawNow : Math.max(rawNow, this.lastNowMs)
    this.lastNowMs = now

    // ---- 目标位置：坏值沿用上一帧（NaN 不该让档位在 idle/motion 之间来回跳）。
    const targetX = finiteOr(input.targetX, this.lastTargetX ?? 0)
    const targetY = finiteOr(input.targetY, this.lastTargetY ?? 0)
    const previousTargetX = this.lastTargetX
    const previousTargetY = this.lastTargetY
    this.lastTargetX = targetX
    this.lastTargetY = targetY

    // ---- 档位判定
    // 交互时间戳非有限（NaN / ±Infinity）一律视为"很久以前"：初始值用 -Infinity 最稳妥。
    const interactionAge = Number.isFinite(input.lastInteractionAtMs)
      ? now - input.lastInteractionAtMs
      : Number.POSITIVE_INFINITY
    const forcedActive = input.forcedActive === true
    const active =
      forcedActive || (interactionAge <= config.activeWindowMs && interactionAge >= 0)

    let moved = input.isMoving === true
    if (!moved && previousTargetX !== null && previousTargetY !== null) {
      const dx = targetX - previousTargetX
      const dy = targetY - previousTargetY
      moved = Math.hypot(dx, dy) > config.motionEpsilonDip
    }

    const tier: RenderTier = active ? 'active' : moved ? 'motion' : input.isSleeping === true ? 'sleep' : 'idle'
    this.currentTier = tier
    const targetFps = fpsForTier(tier, config)
    const minIntervalMs = 1000 / targetFps

    // ---- 首帧：没有历史间隔，立刻渲染，dt 记 0（puppet 内部会 clamp 到 ≥1）。
    if (this.lastRenderAtMs === null) {
      return this.render(now, tier, targetFps, 0)
    }

    const sinceRender = now - this.lastRenderAtMs
    if (sinceRender >= minIntervalMs - INTERVAL_TOLERANCE_MS) {
      return this.render(now, tier, targetFps, clampDt(sinceRender))
    }

    // ---- 跳帧：不渲染、只累计；dtMs 仍返回"距上次真实渲染"的累计间隔，
    // 调用方即使拿它做统计也不会看到 0 或负数。
    this.skipped += 1
    this.skippedSinceRender += 1
    return {
      shouldRender: false,
      tier,
      targetFps,
      dtMs: clampDt(sinceRender),
      droppedFrames: this.skippedSinceRender,
    }
  }

  /** 统计清零（generation 重建/renderer 重载恢复时调用）。 */
  reset(): void {
    this.lastNowMs = null
    this.lastRenderAtMs = null
    this.lastTargetX = null
    this.lastTargetY = null
    this.currentTier = 'idle'
    this.rendered = 0
    this.skipped = 0
    this.skippedSinceRender = 0
  }

  private render(now: number, tier: RenderTier, targetFps: number, dtMs: number): RenderTick {
    const droppedFrames = this.skippedSinceRender
    this.lastRenderAtMs = now
    this.rendered += 1
    this.skippedSinceRender = 0
    return { shouldRender: true, tier, targetFps, dtMs, droppedFrames }
  }
}

/** 把间隔夹进 [0, MAX_DT_MS]；非有限值返回 0（调用方拿到的 dt 永远可用）。 */
function clampDt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return value > MAX_DT_MS ? MAX_DT_MS : value
}
