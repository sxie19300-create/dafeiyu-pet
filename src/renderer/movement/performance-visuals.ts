// 表演（抱鼠标 / 窥边）的纯视觉叠加函数：只吃显式输入，不读时钟、不碰 DOM、不用随机数。
//
// 为什么单独成文件：app.ts 的执行时间轴与单测必须共用同一份确定性公式；
// 这里只产出"本帧渲染该叠加什么"，不改变 MovementEngine 状态、位置检查点或窗口锚点。
// 探头偏移同样只影响渲染位置（drawLocal 的临时量），不回写 movement.checkpoint。

import type { CharacterAction, InteractionMode, PerformanceSide } from '../../shared/contracts.js'
import { PEEK_GEOMETRY } from '../../shared/performance.js'

/** 抱鼠标贴贴：轻蹭一个来回的周期（ms）。 */
export const CUDDLE_NUZZLE_PERIOD_MS = 1_400
/** 抱鼠标贴贴：呼吸起伏周期（ms）。 */
export const CUDDLE_BREATH_PERIOD_MS = 2_600
/** 窥边稳态：呼吸起伏周期（ms）。 */
export const PEEK_BREATH_PERIOD_MS = 3_400
/** 窥边局部探头：每次探出的持续时长（ms，约 1 秒）。 */
export const PEEK_PROBE_DURATION_MS = 1_000
/** 窥边稳态歪头角度（弧度）：左边缘 +0.34（顺时针向屏幕内），右边缘取反。 */
export const PEEK_TILT_RAD = 0.34
/** 抱鼠标贴贴的基准倾斜与轻蹭幅度（弧度）：角色在光标左侧 +0.10，右侧 -0.10。 */
export const CUDDLE_TILT_RAD = 0.10
export const CUDDLE_NUZZLE_RAD = 0.02
/** 呼吸挤压的上下限（1 为原始，<1 压扁）。 */
export const BREATH_SQUASH_MIN = 0.985
export const BREATH_SQUASH_MAX = 1.0
/** 窥边探头周期的基准（ms）与按 id 递增的步长：7000 + (id % 5) * 1000 → 7–11 秒。 */
export const PEEK_PROBE_BASE_PERIOD_MS = 7_000
export const PEEK_PROBE_PERIOD_STEP_MS = 1_000

function safeElapsed(elapsedMs: number): number {
  return Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
}

/** 0.985–1.0 的呼吸挤压：周期正弦映射到给定上下限；坏周期回退默认值。 */
export function breathSquash(elapsedMs: number, periodMs: number): number {
  const t = safeElapsed(elapsedMs)
  const period = Number.isFinite(periodMs) && periodMs > 0 ? periodMs : PEEK_BREATH_PERIOD_MS
  const mid = (BREATH_SQUASH_MAX + BREATH_SQUASH_MIN) / 2
  const amp = (BREATH_SQUASH_MAX - BREATH_SQUASH_MIN) / 2
  return mid + amp * Math.sin((2 * Math.PI * t) / period)
}

export type CuddleHoldingVisual = Readonly<{ rotation: number; squash: number }>

/**
 * 抱鼠标贴贴阶段（本地阶段 'holding'）的姿态叠加。
 *
 * 角色在光标左侧时朝右倾（+0.10），右侧取反；叠加上 ±0.02 的轻蹭正弦与 0.985–1.0 的呼吸挤压。
 * elapsedMs 为进入 holding 后的本地单调时长；仅在本帧表演处于 holding 时由 app.ts 采样，
 * 计划清空/被拖拽时不调用，渲染姿势因此不会残留倾斜或挤压。
 */
export function cuddleHoldingVisual(side: PerformanceSide, elapsedMs: number): CuddleHoldingVisual {
  const t = safeElapsed(elapsedMs)
  const base = side === 'left' ? CUDDLE_TILT_RAD : -CUDDLE_TILT_RAD
  const rotation = base + CUDDLE_NUZZLE_RAD * Math.sin((2 * Math.PI * t) / CUDDLE_NUZZLE_PERIOD_MS)
  return { rotation, squash: breathSquash(t, CUDDLE_BREATH_PERIOD_MS) }
}

export type PeekHiddenVisual = Readonly<{ rotation: number; squash: number }>

/** 窥边稳态（本地阶段 hidden）的姿态叠加：贴边歪头 + 轻呼吸。 */
export function peekHiddenVisual(side: PerformanceSide, elapsedMs: number): PeekHiddenVisual {
  const t = safeElapsed(elapsedMs)
  return {
    rotation: side === 'left' ? PEEK_TILT_RAD : -PEEK_TILT_RAD,
    squash: breathSquash(t, PEEK_BREATH_PERIOD_MS),
  }
}

/** 窥边探头的周期（ms）：7–11 秒，由计划 id 确定性决定（同一 id 每次回放一致）。 */
export function peekProbePeriodMs(id: number): number {
  const key = Number.isFinite(id) ? Math.abs(Math.trunc(id)) : 0
  return PEEK_PROBE_BASE_PERIOD_MS + (key % 5) * PEEK_PROBE_PERIOD_STEP_MS
}

/**
 * 探头包络：每个周期开头的 PEEK_PROBE_DURATION_MS 内走 0→1→0 的升余弦（两端值为 0、斜率连续），
 * 其余时间严格为 0。elapsedMs 为进入 hidden 后的本地单调时长。
 */
export function peekProbeEnvelope(id: number, elapsedMs: number): number {
  const t = safeElapsed(elapsedMs)
  const phase = t % peekProbePeriodMs(id)
  if (!(phase < PEEK_PROBE_DURATION_MS)) return 0
  const u = phase / PEEK_PROBE_DURATION_MS
  return 0.5 - 0.5 * Math.cos(2 * Math.PI * u)
}

/**
 * 只用于渲染的探头水平偏移（屏幕 DIP，向右为正）：
 * 左边缘向屏幕内（+10），右边缘向屏幕内（-10）；峰值取共享 PEEK_GEOMETRY.probeOutDip。
 */
export function peekProbeOffset(id: number, elapsedMs: number, side: PerformanceSide): number {
  const magnitude = PEEK_GEOMETRY.probeOutDip * peekProbeEnvelope(id, elapsedMs)
  return side === 'left' ? magnitude : -magnitude
}

/**
 * 表演覆盖动作：Main 在表演期间把它们写进 pose.action（tumble / cuddle / peek）。
 * 这些动作本身不直接决定视觉姿势 —— 实际姿势只由本帧 perfAction 显式给出；
 * 当 perfAction 为空（表演被压制、cuddle 本地退回等）时不能把覆盖动作当成基础姿势漏出去。
 */
export function isPerformanceOverrideAction(action: CharacterAction): boolean {
  return action === 'tumble' || action === 'tumble-stagger' ||
    action === 'cuddle' || action === 'cuddle-reach' ||
    action === 'peek' || action === 'peek-out' || action === 'peek-wake'
}

export type VisualActionContext = Readonly<{
  /** Main 快照里的 pose.action。 */
  action: CharacterAction
  mode: InteractionMode
  /** 本地是否正在拖拽（drag.active）。 */
  dragging: boolean
  menuOpen: boolean
  /** 当前是否存在气泡。 */
  bubble: boolean
  /** MovementEngine 本帧输出是否在移动（out.moving）。 */
  moving: boolean
  /** 是否处于"上报 landed 后等待 Main 表演快照"的短窗。 */
  landingWait: boolean
  /** 本帧表演动作（仅由本地对齐的表演运行态产生）；无表演/被压制为 null。 */
  perfAction: CharacterAction | null
  /** 本帧是否允许显示表演（有对齐的表演且未被拖拽/菜单压制）。 */
  perfVisible: boolean
}>

/**
 * 选出本帧交给 WhalePuppet 的视觉动作（F3 的纯逻辑，便于单测）。
 *
 * 优先级：菜单 idle > 拖拽 dragged > 表演 perfAction > 气泡 talk > 基础动作。
 * - 拖拽：本地 drag.active、Main 的 dragged 动作或 dragged 模式任一成立都算拖拽；
 * - 表演：perfAction 非空且 perfVisible 时优先于气泡 talk；
 * - 基础动作：tumble/cuddle/peek 是"表演覆盖"动作，perfAction 为空时一律回退 idle，
 *   防止 cuddle 本地退回/peek 被压制时角色一边普通移动一边显示表演姿势；
 * - 等待落地计划的短窗（landingWait）里不把 walk 塌回 idle，避免"停稳→表演"之间闪一帧待机。
 */
export function selectVisualAction(ctx: VisualActionContext): CharacterAction {
  const dragged = ctx.dragging || ctx.action === 'dragged' || ctx.mode === 'dragged'
  if (ctx.menuOpen) return 'idle'
  if (dragged) return 'dragged'
  if (ctx.perfAction !== null && ctx.perfVisible) return ctx.perfAction
  if (ctx.bubble && ctx.action !== 'sleep') return 'talk'
  const base: CharacterAction = isPerformanceOverrideAction(ctx.action) ? 'idle' : ctx.action
  if (base === 'walk' && !ctx.moving && !ctx.landingWait) return 'idle'
  return base
}
