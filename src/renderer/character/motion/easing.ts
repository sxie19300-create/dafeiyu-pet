// 缓动函数（SPECIFICATION 4.3：弹跳、挤压拉伸、睡眠过渡等一次性动作用）。
//
// 为什么单独成模块：一次性动作（jump/stretch/poke）只需要“把 0..1 的时间进度
// 映射成 0..1 的表现量”，不应该各自内联 sin 公式；集中在这里才能被测试覆盖，
// 也方便 puppet 与未来的 Live2D/Spine 共用同一套手感。
//
// 纯函数：不读时间、不持状态。t 先夹到 0..1，越界输入不会让动作“倒放”。

export type EasingName = 'linear' | 'easeOutCubic' | 'easeInOutSine' | 'easeOutBack' | 'easeOutElastic'

/** 把 t 夹到 0..1；非有限数按 0 处理（渲染循环遇到坏值宁可不动，不要 NaN 传染）。 */
function clamp01(t: number): number {
  if (!Number.isFinite(t)) return 0
  return t < 0 ? 0 : t > 1 ? 1 : t
}

/** easeOutBack 的回弹系数（经典 1.70158，回弹约 10%，肉眼可见但不夸张）。 */
const BACK_C1 = 1.70158
const BACK_C3 = BACK_C1 + 1

/** easeOutElastic 的两个常量：衰减指数与角频率（经典 2π/3）。 */
const ELASTIC_DECAY = 10
const ELASTIC_OMEGA = (2 * Math.PI) / 3

function easeOutCubic(t: number): number {
  const inverse = 1 - t
  return 1 - inverse * inverse * inverse
}

function easeInOutSine(t: number): number {
  return -(Math.cos(Math.PI * t) - 1) / 2
}

function easeOutBack(t: number): number {
  const shifted = t - 1
  return 1 + BACK_C3 * shifted * shifted * shifted + BACK_C1 * shifted * shifted
}

function easeOutElastic(t: number): number {
  // 端点单独返回精确值：公式在 t=1 时只能近似到 1，端点是"必须精确"的验收点。
  if (t <= 0) return 0
  if (t >= 1) return 1
  return Math.pow(2, -ELASTIC_DECAY * t) * Math.sin((t * ELASTIC_DECAY - 0.75) * ELASTIC_OMEGA) + 1
}

/**
 * 缓动求值。
 *
 * 返回 0..1 是常态；`easeOutBack` / `easeOutElastic` 中途会略微超过 1 再回落，
 * 这是它们存在的意义（挤压回弹、果冻感），调用方需要自己决定是否夹取。
 */
export function ease(name: EasingName, t: number): number {
  const progress = clamp01(t)
  // 端点是"必须精确"的验收口径：公式在 0/1 附近可能给出 -0 或 0.999999，
  // 统一在这里收口，调用方可以直接用 === 0 / === 1 判断动作开始与结束。
  if (progress <= 0) return 0
  if (progress >= 1) return 1
  switch (name) {
    case 'linear':
      return progress
    case 'easeOutCubic':
      return easeOutCubic(progress)
    case 'easeInOutSine':
      return easeInOutSine(progress)
    case 'easeOutBack':
      return easeOutBack(progress)
    case 'easeOutElastic':
      return easeOutElastic(progress)
    default:
      return progress
  }
}

/**
 * 0→1→0 的平滑包络，用于“一次性动作”的幅度包络（弹跳高度、挤压倍率）。
 *
 * 为什么用升余弦而不是 sin(πt)：
 * - sin(πt) 在两端导数为 π（不为 0），动作起止会“突然启动/突然刹住”；
 * - (1 - cos(2πt))/2 两端导数都为 0，起止平滑，且严格 0 → 1 → 0、值域 [0,1]。
 *
 * 越界与非法输入先夹到 0..1：envelope(-1) 与 envelope(2) 都返回 0（动作已结束）。
 */
export function envelope(t: number): number {
  const progress = clamp01(t)
  const raw = 0.5 - 0.5 * Math.cos(2 * Math.PI * progress)
  // 浮点运算可能给出 1+1e-16 或 -1e-17，夹一下保证值域断言稳定。
  return raw <= 0 ? 0 : raw >= 1 ? 1 : raw
}
