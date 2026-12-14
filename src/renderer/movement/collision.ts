// 活动区边界（SPECIFICATION 6.2：边界碰撞 / 屏幕区域限制）。
//
// 为什么把这些做成纯函数：
// - MovementEngine 每帧都要夹取、反弹、算停靠点，纯函数没有隐藏状态，
//   同 seed 同输入才能逐帧复现（Phase 3 回归测试依赖这一点）；
// - Renderer 的 stage 可能来自窗口局部坐标（B 策略紧凑窗），也可能是叠加后的屏幕坐标，
//   本模块只认 Rect，不解释坐标系，接线方给什么坐标就返回什么坐标；
// - 半径扣除统一在这里做：角色中心到舞台边缘的距离永远 ≥ radiusDip，
//   避免"角色边缘露出屏幕外"（Phase 3 验收项：不跑出有效屏幕区域）。

import type { MotionState } from './physics.js'

export type StageRect = Readonly<{ x: number; y: number; width: number; height: number }>

export type ClampedPoint = Readonly<{ x: number; y: number; hitX: boolean; hitY: boolean }>

/** 撞墙反弹的默认恢复系数：0.45 表示撞墙后保留 45% 速度，看起来"软弹"而不是硬撞。 */
const DEFAULT_RESTITUTION = 0.45

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

/** 反向并衰减；结果为 0 时统一成 +0（避免 -0 混进比较/序列化）。 */
function reflect(value: number, factor: number): number {
  const flipped = -value * factor
  return flipped === 0 ? 0 : flipped
}

type UsableBounds = Readonly<{
  minX: number
  maxX: number
  minY: number
  maxY: number
  centerX: number
  centerY: number
}>

/**
 * 角色中心可用的矩形（已扣掉半径）。
 *
 * 退化处理：活动区比角色直径还小时，min = max = 中心，
 * 否则 min > max 会让夹取函数"在两个错误答案间跳"，产生抖动。
 */
function usableBounds(stage: StageRect, radiusDip: number): UsableBounds {
  const width = Math.max(0, finiteOr(stage.width, 0))
  const height = Math.max(0, finiteOr(stage.height, 0))
  const centerX = finiteOr(stage.x, 0) + width / 2
  const centerY = finiteOr(stage.y, 0) + height / 2
  const radius = Math.max(0, finiteOr(radiusDip, 0))
  const halfX = Math.max(0, width / 2 - radius)
  const halfY = Math.max(0, height / 2 - radius)
  return {
    minX: centerX - halfX,
    maxX: centerX + halfX,
    minY: centerY - halfY,
    maxY: centerY + halfY,
    centerX,
    centerY,
  }
}

/**
 * 把点夹进活动区，同时给出是否发生碰撞（供表现层做"撞墙"反馈）。
 *
 * 非有限坐标不算"撞墙"而是"坏输入"：返回中心点且 hit 为 false，
 * 这样上层不会因为一个 NaN 触发挤压动画或反弹逻辑。
 */
export function clampToStage(
  point: Readonly<{ x: number; y: number }>,
  stage: StageRect,
  radiusDip: number,
): ClampedPoint {
  const bounds = usableBounds(stage, radiusDip)
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return { x: bounds.centerX, y: bounds.centerY, hitX: false, hitY: false }
  }
  const x = clamp(point.x, bounds.minX, bounds.maxX)
  const y = clamp(point.y, bounds.minY, bounds.maxY)
  return { x, y, hitX: x !== point.x, hitY: y !== point.y }
}

/**
 * 撞墙反弹：把越界分量的速度反向并按 restitution 衰减（0–1，默认 0.45）。
 *
 * 只翻转"确实撞到的那一轴"：贴着右墙横向滑行时不应该把纵向速度也打掉。
 * 角速度同样反向衰减（视觉上滚动方向随反弹翻转），否则撞墙后会在原地空转。
 */
export function bounceVelocity(
  state: MotionState,
  clamped: Readonly<{ hitX: boolean; hitY: boolean }>,
  restitution: number = DEFAULT_RESTITUTION,
): MotionState {
  const e = clamp(finiteOr(restitution, DEFAULT_RESTITUTION), 0, 1)
  const vx = finiteOr(state.vx, 0)
  const vy = finiteOr(state.vy, 0)
  const angularVelocity = finiteOr(state.angularVelocity, 0)
  const hit = clamped.hitX || clamped.hitY
  return {
    x: finiteOr(state.x, 0),
    y: finiteOr(state.y, 0),
    vx: clamped.hitX ? reflect(vx, e) : vx,
    vy: clamped.hitY ? reflect(vy, e) : vy,
    angularVelocity: hit ? reflect(angularVelocity, e) : angularVelocity,
  }
}

export type DockingSlot = 'left' | 'right' | 'center' | 'bottom' | 'top'

/**
 * 停靠点：在活动区内按名字取一个稳定的落脚点（rest/idle/sleep 用）。
 *
 * 约定与屏幕坐标一致：y 向下增大，因此 bottom 是 maxY。全部返回**扣掉半径后**的中心点，
 * 保证角色整个身体都在活动区内（贴着屏幕边缘睡觉也不会露半条鱼）。
 */
export function dockingPoint(
  stage: StageRect,
  radiusDip: number,
  slot: DockingSlot,
): Readonly<{ x: number; y: number }> {
  const bounds = usableBounds(stage, radiusDip)
  switch (slot) {
    case 'left':
      return { x: bounds.minX, y: bounds.centerY }
    case 'right':
      return { x: bounds.maxX, y: bounds.centerY }
    case 'top':
      return { x: bounds.centerX, y: bounds.minY }
    case 'bottom':
      return { x: bounds.centerX, y: bounds.maxY }
    case 'center':
    default:
      return { x: bounds.centerX, y: bounds.centerY }
  }
}
