// 落地反馈：把拖动松手后的手感分成 软着地 / 踉跄 / 摔跤再爬起 三档，
// 并给出纯确定性的表演曲线供 Renderer 逐帧采样。
//
// 为什么是纯函数：
// - 分档只看 Renderer 已观测到的累计位移、松手速度与下坠距离，Main 只接收离散结果，
//   同输入必须同输出，回归与回放才能复现；
// - 表演曲线只吃 elapsedMs / durationMs / direction，不读时钟、不碰 DOM、不用随机数；
// - 分段在边界处取值相同并用零斜率缓动衔接，表演开始/结束返回恒等姿势，避免肉眼跳变。

import type { DropSeverity } from '../../shared/contracts.js'
import { isDropSeverity, tumbleDurationMs } from '../../shared/performance.js'

export type LandingInput = Readonly<{
  /** 松手前累计移动距离（DIP），用于识别"拖了很远才松手"。 */
  movedDip: number
  /** 松手瞬间的速度（DIP/s），取松手前窗口的估计值。 */
  releaseSpeedDipPerSec: number
  /** 松手到停稳之间的下坠距离（DIP）。 */
  dropDip: number
}>

export type TumbleVisual = Readonly<{
  /** 整体旋转（弧度，顺时针为正；direction=-1 时取反）。 */
  rotation: number
  /** 纵向缩放系数：1 不缩放，<1 压扁。 */
  squash: number
  /** 视觉上抬高度（DIP，正数向上）；Renderer 从 y 中减去。 */
  liftDip: number
  /** 这段表演使用 tumble 专用选帧还是保持 idle 姿势。 */
  pose: 'idle' | 'tumble'
}>

// 判定阈值：组合通道在中等速度 + 明显落差时提前升到 tumble。
const TUMBLE_SPEED = 420
const TUMBLE_DROP = 90
const COMBO_SPEED = 200
const COMBO_DROP = 36
const STAGGER_SPEED = 110
const STAGGER_DROP = 28
const STAGGER_MOVED = 60

function nonNegativeFinite(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

/**
 * 把关停稳时的观测值映射为落地档位。
 *
 * 调用方只对已确认的拖动松手调用，因此最低档固定为 soft（不存在 none）。
 * 坏输入清洗成 0：NaN/Infinity 视为未观测到，负数视为没有贡献；
 * 判定顺序从强到弱，达到即返回，避免同一输入因通道顺序不同而漂移。
 */
export function classifyDrop(input: LandingInput): DropSeverity {
  const movedDip = nonNegativeFinite(input.movedDip)
  const releaseSpeed = nonNegativeFinite(input.releaseSpeedDipPerSec)
  const dropDip = nonNegativeFinite(input.dropDip)

  if (
    releaseSpeed >= TUMBLE_SPEED
    || dropDip >= TUMBLE_DROP
    || (releaseSpeed >= COMBO_SPEED && dropDip >= COMBO_DROP)
  ) {
    return 'tumble'
  }
  if (releaseSpeed >= STAGGER_SPEED || dropDip >= STAGGER_DROP || movedDip >= STAGGER_MOVED) {
    return 'stagger'
  }
  return 'soft'
}

/** 松手瞬间的落地观测（由 Renderer 在松手时记录，自由滑行期间保持不变）。 */
export type DropRelease = Readonly<{
  /** 松手前累计移动距离（DIP）。 */
  movedDip: number
  /** 松手瞬间的抛出速度（DIP/s，经 MovementEngine 新鲜度规则清洗）。 */
  releaseSpeedDipPerSec: number
  /** 抛出/拖动方向（只决定摔跤的镜像）。 */
  direction: -1 | 1
  /** 松手瞬间角色中心的屏幕 DIP 纵坐标（向下增大）。 */
  releaseY: number
}>

export type DropResolution = Readonly<{
  severity: DropSeverity
  direction: -1 | 1
  /** 松手→停稳期间**实际向下**的位移（DIP，>=0；坏值按 0）。 */
  dropDip: number
}>

/**
 * 解析一次落地的档位与落差（阶段 A 修复 F1）。
 *
 * 为什么 dropDip 不能用"松手瞬间的纵向总位移"：慢慢向下拖 90 DIP 也会因此误判成完整摔跤，
 * 向上提再放下又不算下坠。这里的 dropDip 只表示**松手后到停稳**这段自由滑行中实际向下的位移：
 *   dropDip = max(0, stopY - releaseY)
 * 原地松手时调用方传 stopY = releaseY（dropDip = 0）；慢拖向下只按 movedDip 得 stagger；
 * 完整 tumble 只来自高速抛出、松手后真正下坠，或两者组合。任何坏值（NaN/Infinity）按 0 处理。
 */
export function resolveDrop(release: DropRelease, stopY: number): DropResolution {
  const direction: -1 | 1 = release.direction === -1 ? -1 : 1
  const validY = Number.isFinite(release.releaseY) && Number.isFinite(stopY)
  const dropDip = validY ? Math.max(0, stopY - release.releaseY) : 0
  const severity = classifyDrop({
    movedDip: release.movedDip,
    releaseSpeedDipPerSec: release.releaseSpeedDipPerSec,
    dropDip,
  })
  return { severity, direction, dropDip }
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

/** 标准 smoothstep：两端值为 0/1 且两端斜率为 0，用于小回摆的分段衔接。 */
function smoothstep(value: number): number {
  const x = clamp01(value)
  return x * x * (3 - 2 * x)
}

/** 缓入缓出三次曲线：两端斜率为 0，中段更快，适合"加速倒下"与"回正"。 */
function easeInOutCubic(value: number): number {
  const x = clamp01(value)
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2
}

/** 缓出三次曲线：起步最快、到峰值时减速，适合踉跄的第一次侧倾。 */
function easeOutCubic(value: number): number {
  const x = clamp01(value)
  return 1 - Math.pow(1 - x, 3)
}

/** 归整 -0，避免方向镜像后的零被 Object.is / 序列化当成负数。 */
function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

function idleVisual(): TumbleVisual {
  return { rotation: 0, squash: 1, liftDip: 0, pose: 'idle' }
}

type RawVisual = Readonly<{ rotation: number; squash: number; liftDip: number }>

function softRaw(t: number): RawVisual {
  const wave = Math.sin(Math.PI * t)
  // 三倍频抖动乘一个两端为 0 的包络：起手朝 direction 一点，中段反向回弹，收尾回正。
  return {
    rotation: 0.072 * Math.sin(3 * Math.PI * t) * wave,
    squash: 1 - 0.038 * wave * wave,
    liftDip: 0,
  }
}

function staggerRaw(t: number): RawVisual {
  // 侧倾到峰值后只回摆一小段（-0.08），随后回正；不是完整倒地。
  let rotation: number
  if (t < 0.36) {
    rotation = 0.34 * easeOutCubic(t / 0.36)
  } else if (t < 0.62) {
    rotation = 0.34 + (-0.08 - 0.34) * smoothstep((t - 0.36) / (0.62 - 0.36))
  } else {
    rotation = -0.08 + (0 - -0.08) * smoothstep((t - 0.62) / (1 - 0.62))
  }

  // 先被压下去一点（0.923），回弹时轻微过伸（1.018），再收敛回 1。
  let squash: number
  if (t < 0.3) {
    squash = 1 - 0.077 * smoothstep(t / 0.3)
  } else if (t < 0.5) {
    squash = 0.923 + 0.095 * smoothstep((t - 0.3) / 0.2)
  } else if (t < 0.7) {
    squash = 1.018 - 0.031 * smoothstep((t - 0.5) / 0.2)
  } else {
    squash = 0.987 + 0.013 * smoothstep((t - 0.7) / 0.3)
  }

  // 踉跄时整个人轻轻弹起一下，峰值 2.6 DIP。
  const wave = Math.sin(Math.PI * t)
  return { rotation, squash, liftDip: 2.6 * wave * wave }
}

/**
 * 两端为 0、峰值恰为 peak 的小弧线（16·u²·(1-u)²）。
 * 区间外严格返回 0，保证"其余时间为 0"不被浮点噪声污染。
 */
function liftArc(t: number, start: number, end: number, peak: number): number {
  if (!(t > start && t < end)) return 0
  const u = (t - start) / (end - start)
  const k = 4 * u * (1 - u)
  return peak * k * k
}

function tumbleRaw(t: number): RawVisual {
  // 旋转：反向预备(-0.07) → 侧倒(0.92) → 躺倒轻微回弹(0.90–0.94) → 回正过冲(-0.05) → 保持 0。
  let rotation: number
  if (t < 0.14) {
    rotation = -0.07 * smoothstep(t / 0.14)
  } else if (t < 0.46) {
    rotation = -0.07 + 0.99 * easeInOutCubic((t - 0.14) / (0.46 - 0.14))
  } else if (t < 0.52) {
    rotation = 0.92 + 0.02 * smoothstep((t - 0.46) / (0.52 - 0.46))
  } else if (t < 0.59) {
    rotation = 0.94 - 0.04 * smoothstep((t - 0.52) / (0.59 - 0.52))
  } else if (t < 0.66) {
    rotation = 0.90 + 0.02 * smoothstep((t - 0.59) / (0.66 - 0.59))
  } else if (t < 0.84) {
    rotation = 0.92 * (1 - easeInOutCubic((t - 0.66) / (0.84 - 0.66)))
  } else if (t < 0.91) {
    rotation = -0.05 * smoothstep((t - 0.84) / (0.91 - 0.84))
  } else if (t < 0.94) {
    rotation = -0.05 * (1 - smoothstep((t - 0.91) / (0.94 - 0.91)))
  } else {
    rotation = 0
  }

  // 纵向缩放：起势轻拉伸(1.035) → 压扁(0.87) → 躺倒期小回弹 → 起身过伸(1.04) → 收敛回 1。
  let squash: number
  if (t < 0.10) {
    squash = 1 + 0.035 * smoothstep(t / 0.10)
  } else if (t < 0.46) {
    squash = 1.035 - 0.165 * easeInOutCubic((t - 0.10) / (0.46 - 0.10))
  } else if (t < 0.53) {
    squash = 0.87 + 0.03 * smoothstep((t - 0.46) / (0.53 - 0.46))
  } else if (t < 0.60) {
    squash = 0.90 - 0.025 * smoothstep((t - 0.53) / (0.60 - 0.53))
  } else if (t < 0.66) {
    squash = 0.875 + 0.015 * smoothstep((t - 0.60) / (0.66 - 0.60))
  } else if (t < 0.79) {
    squash = 0.89 + 0.15 * easeInOutCubic((t - 0.66) / (0.79 - 0.66))
  } else if (t < 0.87) {
    squash = 1.04 - 0.055 * smoothstep((t - 0.79) / (0.87 - 0.79))
  } else if (t < 0.94) {
    squash = 0.985 + 0.015 * smoothstep((t - 0.87) / (0.94 - 0.87))
  } else {
    squash = 1
  }

  // 起势后仰与倒地冲击各弹起一个小弧线，峰值 4.5 / 5.2 DIP，其余时间为 0。
  const liftDip = liftArc(t, 0, 0.14, 4.5) + liftArc(t, 0.40, 0.54, 5.2)
  return { rotation, squash, liftDip }
}

/**
 * 采样落地表演在某一时刻的视觉参数。
 *
 * - 纯函数、确定性、无 DOM/时钟/随机；
 * - durationMs 非有限或 <= 0 时回退到 Main 共享的三档时长；
 * - elapsedMs 非有限按 0，再按 [0, durationMs] 夹取，超界与端点返回恒等 idle；
 * - direction 只镜像 rotation，其余分量与方向无关。
 */
export function tumbleVisual(
  input: Readonly<{ severity: DropSeverity; elapsedMs: number; durationMs: number; direction: -1 | 1 }>,
): TumbleVisual {
  const severity: DropSeverity = isDropSeverity(input.severity) ? input.severity : 'soft'
  const elapsedMs = Number.isFinite(input.elapsedMs) ? input.elapsedMs : 0
  const durationMs = Number.isFinite(input.durationMs) && input.durationMs > 0
    ? input.durationMs
    : tumbleDurationMs(severity)
  const t = clamp(elapsedMs / durationMs, 0, 1)
  if (t <= 0 || t >= 1) return idleVisual()

  const direction: -1 | 1 = input.direction === -1 ? -1 : 1
  const raw = severity === 'soft' ? softRaw(t) : severity === 'stagger' ? staggerRaw(t) : tumbleRaw(t)
  return {
    rotation: normalizeZero(clamp(raw.rotation * direction, -1.2, 1.2)),
    squash: clamp(raw.squash, 0.8, 1.1),
    liftDip: clamp(raw.liftDip, 0, 8),
    pose: severity === 'soft' ? 'idle' : 'tumble',
  }
}

/**
 * 新素材（踉跄/侧倒/发懵/起身四个关键帧）的动作叠加曲线。
 *
 * 画师已在关键帧里画出侧倒与坐起姿态，因此不再叠加旧 `tumbleVisual` 那种最大 0.92 rad
 * 的整体旋转；只保留轻微挤压、发懵期的细小摇摆与两段小弹跳，避免把已躺倒的角色再转歪。
 * soft 仍复用旧曲线；stagger 只做轻微呼吸/弹起；tumble 覆盖 4 个关键帧的过渡时刻。
 */
export function tumbleKeyframeVisual(
  input: Readonly<{ severity: DropSeverity; elapsedMs: number; durationMs: number; direction: -1 | 1 }>,
): TumbleVisual {
  const severity: DropSeverity = isDropSeverity(input.severity) ? input.severity : 'soft'
  if (severity === 'soft') return tumbleVisual(input)
  const elapsedMs = Number.isFinite(input.elapsedMs) ? input.elapsedMs : 0
  const durationMs = Number.isFinite(input.durationMs) && input.durationMs > 0
    ? input.durationMs
    : tumbleDurationMs(severity)
  const t = clamp(elapsedMs / durationMs, 0, 1)
  if (t <= 0 || t >= 1) return idleVisual()
  const direction: -1 | 1 = input.direction === -1 ? -1 : 1

  if (severity === 'stagger') {
    // 踉跄帧本身已歪身；只让身体有一下轻微下沉和弹起，绝不额外旋转整图。
    const wave = Math.sin(Math.PI * t)
    return {
      rotation: 0,
      squash: clamp(1 - 0.03 * wave * wave, 0.86, 1.06),
      liftDip: clamp(2 * wave * wave, 0, 8),
      pose: 'tumble',
    }
  }

  // 关键帧时间（与 whale-motion 的 tumble 时间轴一致）：
  // 0–0.12 踉跄 → 0.12–0.36 侧倒 → 0.36–0.68 发懵 → 0.68–0.88 起身 → 0.88–1 回正。
  const bump = (center: number, width: number, amplitude: number): number => {
    const d = (t - center) / width
    if (d <= -1 || d >= 1) return 0
    const k = 1 - d * d
    return amplitude * k * k
  }
  // 发懵期的小幅左右摇摆：两个完整周期、两端包络为 0，幅度只有 ±0.016 rad。
  const dazedProgress = (t - 0.36) / (0.68 - 0.36)
  const wobble = dazedProgress > 0 && dazedProgress < 1
    ? Math.sin(dazedProgress * Math.PI * 4) * Math.sin(dazedProgress * Math.PI)
    : 0
  const squash =
    1 - bump(0.14, 0.07, 0.03) - bump(0.56, 0.08, 0.014) + bump(0.74, 0.06, 0.012) - bump(0.92, 0.04, 0.012)
  const liftDip = liftArc(t, 0.10, 0.22, 1.8) + liftArc(t, 0.68, 0.82, 2.4)
  return {
    rotation: normalizeZero(clamp(0.016 * wobble * direction, -0.04, 0.04)),
    squash: clamp(squash, 0.86, 1.06),
    liftDip: clamp(liftDip, 0, 8),
    pose: 'tumble',
  }
}
