// 弹簧积分器（SPECIFICATION 4.3：使用弹簧物理模拟自然运动）。
//
// 为什么自己写定步长积分，而不是用解析解：
// - 渲染帧间隔不稳定（跳帧、系统卡顿、窗口最小化后恢复），解析解只对“目标固定 + 参数固定”成立；
// - 固定子步长把大 dt 切成小步，保证任意帧率下同一输入序列可复现，也保证临界/过阻尼不发散；
// - 纯数值模块：不 import electron、不碰 DOM、不读 Date.now()，可以直接在 Node 下单测。
//
// 边界约定：
// - `value` 是“表现量”（像素、弧度、比例都由调用方决定），本模块不解释单位；
// - 非法输入（NaN/Infinity/负 dt）一律忽略，保持上一状态：渲染循环里不能因为一次坏 dt 把角色甩飞。

export type SpringConfig = Readonly<{ stiffness: number; damping: number; mass?: number }>
export type SpringState = Readonly<{ value: number; velocity: number }>

/**
 * 内部子步长上限（ms）。
 *
 * 8ms ≈ 125Hz，比 60 FPS 的 16.7ms 还小一半，积分误差在视觉上不可见；
 * 同时把“大 dt”切成有限步，避免一帧里做几十次积分拖慢渲染。
 */
const MAX_SUBSTEP_MS = 8

/**
 * 单次 step 接受的最大 dt（ms）。
 *
 * 与 app.ts / puppet.ts 的 dt 上限保持一致：窗口挂起数秒后恢复时只推进 100ms，
 * 不让角色因为一次巨大 dt 直接跳到目标（那看起来是瞬移，不是弹性）。
 */
const MAX_DT_MS = 100

const DEFAULT_STIFFNESS = 170
const DEFAULT_DAMPING = 26
const DEFAULT_MASS = 1

/** 参数夹取范围：防止调用方传 0/Infinity 让积分器退化成加加速度器。 */
const MIN_STIFFNESS = 1
const MAX_STIFFNESS = 4000
const MAX_DAMPING = 400
const MIN_MASS = 0.01
const MAX_MASS = 100

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

type ResolvedConfig = Readonly<{ stiffness: number; damping: number; mass: number }>

function resolveConfig(config: SpringConfig | undefined): ResolvedConfig {
  const source = config ?? SPRING_PRESETS.settle
  return {
    stiffness: clamp(finiteOr(source.stiffness, DEFAULT_STIFFNESS), MIN_STIFFNESS, MAX_STIFFNESS),
    damping: clamp(finiteOr(source.damping, DEFAULT_DAMPING), 0, MAX_DAMPING),
    mass: clamp(finiteOr(source.mass ?? DEFAULT_MASS, DEFAULT_MASS), MIN_MASS, MAX_MASS),
  }
}

/**
 * 单通道弹簧。
 *
 * 用半隐式（symplectic）欧拉：先更新速度再更新位置。相比显式欧拉，它不会在
 * 临界阻尼附近缓慢积累能量；配合 ≤8ms 子步长，1000 步后仍收敛在目标附近。
 */
export class Spring {
  private readonly stiffness: number
  private readonly damping: number
  private readonly mass: number

  private current: number
  private speed = 0

  constructor(initial: number, config?: SpringConfig) {
    const resolved = resolveConfig(config)
    this.stiffness = resolved.stiffness
    this.damping = resolved.damping
    this.mass = resolved.mass
    this.current = finiteOr(initial, 0)
  }

  get value(): number {
    return this.current
  }

  /** velocity 供调试/overlay 用；参与动画的只有 value。 */
  get state(): SpringState {
    return { value: this.current, velocity: this.speed }
  }

  /**
   * 定步长积分一步（dt 由调用方按“真实渲染间隔”给）。
   * 返回新的 value；非有限 target 或 dtMs<=0 时不改变状态（保持上一帧表现）。
   */
  step(target: number, dtMs: number): number {
    if (!Number.isFinite(target) || !Number.isFinite(dtMs) || dtMs <= 0) return this.current

    const dt = Math.min(dtMs, MAX_DT_MS)
    // 稳定性：半隐式欧拉在 ω·h < 2 时稳定，取“稳定上限的一半”再与 8ms 取小。
    // 高刚度（ω 大）自动切更细的子步，普通 preset（ω≈13）仍走 8ms，不会白烧 CPU。
    const omega = Math.sqrt(this.stiffness / this.mass)
    const stableLimitMs = omega > 0 ? 1000 / omega : MAX_SUBSTEP_MS
    const substepMs = Math.min(MAX_SUBSTEP_MS, stableLimitMs)

    let remaining = dt
    while (remaining > 0) {
      const stepMs = Math.min(substepMs, remaining)
      remaining -= stepMs
      const seconds = stepMs / 1000
      const acceleration =
        (-this.stiffness * (this.current - target) - this.damping * this.speed) / this.mass
      this.speed += acceleration * seconds
      this.current += this.speed * seconds
    }

    // 兜底：极端参数组合下先保证“不出 NaN/Infinity”，宁可吸附到目标也不要把角色甩飞。
    if (!Number.isFinite(this.current) || !Number.isFinite(this.speed)) {
      this.current = target
      this.speed = 0
    }
    return this.current
  }

  /** 表现重建（generation 变化）时把弹簧归位，避免旧代残留速度。 */
  reset(value: number): void {
    this.current = finiteOr(value, 0)
    this.speed = 0
  }
}

/**
 * 多通道弹簧：gaze.x/gaze.y、bodyLean/bounce 这类同一条时间轴上的成对表现量。
 *
 * 两个通道共用配置但状态完全独立：某一帧 x 传 NaN 只冻结 x，不会连累 y。
 */
export class SpringPair {
  private readonly springX: Spring
  private readonly springY: Spring

  constructor(x = 0, y = 0, config?: SpringConfig) {
    this.springX = new Spring(x, config)
    this.springY = new Spring(y, config)
  }

  step(tx: number, ty: number, dtMs: number): Readonly<{ x: number; y: number }> {
    // 注意：先算 x 再算 y，顺序固定才能保证同输入同输出可复现。
    const x = this.springX.step(tx, dtMs)
    const y = this.springY.step(ty, dtMs)
    return { x, y }
  }

  get value(): Readonly<{ x: number; y: number }> {
    return { x: this.springX.value, y: this.springY.value }
  }
}

/**
 * 预设参数表（阻尼比 ζ = damping / (2·√(stiffness·mass))，mass 默认 1）：
 * - soft   ζ≈0.89：轻微回弹，用于呼吸、浮动的软跟随；
 * - snappy ζ≈1.01：接近临界，快而不荡，用于弹跳/挤压收尾；
 * - settle ζ≈1.00：临界阻尼，用于 gaze/lean 这类“到位即停”的量；
 * - drag   ζ≈1.51：过阻尼，跟手且不甩尾，用于拖拽惯性。
 *
 * 参数是“表现”参数，不是物理单位，改这里只改手感，不影响时间语义。
 */
export const SPRING_PRESETS: Readonly<Record<'soft' | 'snappy' | 'settle' | 'drag', SpringConfig>> = {
  soft: { stiffness: 80, damping: 16 },
  snappy: { stiffness: 320, damping: 36 },
  settle: { stiffness: 170, damping: 26 },
  drag: { stiffness: 420, damping: 62 },
}
