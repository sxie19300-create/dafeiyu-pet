// 自主运动的物理积分器（SPECIFICATION 6.1 / 6.2，模块归属见 2.2：Renderer 只算物理状态，不决定行为目的）。
//
// 为什么自己写一套定步长积分，而不是复用 character/motion/spring.ts：
// - 弹簧积分器只为"表现量朝固定目标收敛"设计，没有速度上限/加速度上限/角速度，
//   也无法表达"自由惯性滑行"；MovementEngine 需要的是可预测的刚体式位移；
// - SPEC 2.2 把"高频局部运动与插值"划给 Renderer，但弹簧是动画表现工具，
//   两者共用一条时间轴会互相污染（弹簧 reset 会顺手清掉物理速度），所以物理自成一条时间轴；
// - 纯函数 + 定步长：不 import electron、不碰 DOM、不读 Date.now()/performance.now()，
//   所有时间由调用方给，因此可以在纯 Node 下单测，也能保证"同输入同输出"。
//
// 关键数值决策：
// - 半隐式（symplectic）欧拉：先更新速度再更新位置，不发散；
// - 阻尼用**精确指数衰减** v *= exp(-λ·h)，指数函数半群性质保证
//   "同样总时长、不同子步切分"得到几乎一致的结果（用 (1-λh) 近似会随步数漂移）；
// - 大 dt 切成 ≤ maxStepMs 的等长子步：rAF 档位在 18/30/60 之间切换、窗口挂起恢复都会
//   给出不规则 dt，等长子步让积分误差稳定且可复现；
// - 总时长再设 1000ms 上限：挂起数秒后恢复时不允许一帧里做上千次子步（那会卡渲染线程），
//   与 app.ts/puppet.ts 的 dt clamp 语义一致（宁可少推进，不要瞬移）。

export type MotionState = Readonly<{
  x: number
  y: number
  vx: number
  vy: number
  angularVelocity: number
}>

export type PhysicsConfig = Readonly<{
  /** 速度上限（DIP/秒）。 */
  maxSpeedDipPerSec: number
  /** 加速度上限（DIP/秒²），同时约束减速。 */
  maxAccelDipPerSec2: number
  /** 线性阻尼（1/秒，越大越快停）。 */
  linearDampingPerSec: number
  /** 角阻尼（1/秒）。 */
  angularDampingPerSec: number
  /** 角速度上限（弧度/秒）。 */
  maxAngularVelocity: number
  /** 定步长上限（ms），超过就切子步，保证稳定。 */
  maxStepMs: number
}>

/**
 * 默认物理参数。
 *
 * 取值理由：
 * - 900 DIP/秒 等于 320 DIP 窗口 0.36 秒横穿，视觉上"快但不瞬移"；
 * - 3200 DIP/秒² 约 0.28 秒到巡航速度，起停有重量感又不拖沓；
 * - 阻尼 4.2/秒 指自由滑行半衰期约 165ms，抛出去约 1.5–2 秒停住；
 * - maxStepMs=4（250Hz）而不是 8：`integrateToward` 的加速度限幅在子步更粗时会让
 *   "100ms 一大步"与"10×10ms 小步"的结果差接近 1 DIP，4ms 把该差压到 0.2 DIP 量级，
 *   在 60 FPS 下也只多 1–2 次子步，CPU 可忽略。
 */
export const DEFAULT_PHYSICS_CONFIG: PhysicsConfig = {
  maxSpeedDipPerSec: 900,
  maxAccelDipPerSec2: 3200,
  linearDampingPerSec: 4.2,
  angularDampingPerSec: 6,
  maxAngularVelocity: 6,
  maxStepMs: 4,
}

/** 单次积分接受的最大总时长（ms）：挂起恢复/时钟回跳时不让一帧做上千次子步。 */
const MAX_FRAME_MS = 1000

/** 角速度"转向侧倾"耦合系数：加速度横向分量越大，滚动越快；0.6 是观感上限而非物理量。 */
const ANGULAR_LEAN_GAIN = 0.6

/** 参数合法范围：防止调用方传 0/Infinity/负数让积分器退化成加加速度器。 */
const LIMITS = {
  maxSpeed: { min: 1, max: 20_000 },
  maxAccel: { min: 1, max: 100_000 },
  damping: { min: 0, max: 100 },
  maxAngular: { min: 0, max: 50 },
  maxStep: { min: 0.5, max: 33 },
} as const

/** 抛出速度估算窗口（ms）：只看最近一小段拖拽位移，太久前的速度不代表"松手瞬间"。 */
const THROW_WINDOW_MS = 120

/** 估算抛出速度所需的最小时间基线（ms）：低于此值做除法会放大采样噪声。 */
const MIN_THROW_BASELINE_MS = 1

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

const RESOLVED_CONFIG_CACHE = new WeakMap<Partial<PhysicsConfig>, PhysicsConfig>()

/** 部分配置 → 完整合法配置：坏值逐项回退默认，避免一个错配置让物理变成 NaN 工厂。 */
export function resolvePhysicsConfig(source?: Partial<PhysicsConfig> | undefined): PhysicsConfig {
  if (source === undefined) return DEFAULT_PHYSICS_CONFIG
  const cached = RESOLVED_CONFIG_CACHE.get(source)
  if (cached !== undefined) return cached
  const base = DEFAULT_PHYSICS_CONFIG
  const resolved: PhysicsConfig = Object.freeze({
    maxSpeedDipPerSec: clamp(finiteOr(source.maxSpeedDipPerSec ?? base.maxSpeedDipPerSec, base.maxSpeedDipPerSec), LIMITS.maxSpeed.min, LIMITS.maxSpeed.max),
    maxAccelDipPerSec2: clamp(finiteOr(source.maxAccelDipPerSec2 ?? base.maxAccelDipPerSec2, base.maxAccelDipPerSec2), LIMITS.maxAccel.min, LIMITS.maxAccel.max),
    linearDampingPerSec: clamp(finiteOr(source.linearDampingPerSec ?? base.linearDampingPerSec, base.linearDampingPerSec), LIMITS.damping.min, LIMITS.damping.max),
    angularDampingPerSec: clamp(finiteOr(source.angularDampingPerSec ?? base.angularDampingPerSec, base.angularDampingPerSec), LIMITS.damping.min, LIMITS.damping.max),
    maxAngularVelocity: clamp(finiteOr(source.maxAngularVelocity ?? base.maxAngularVelocity, base.maxAngularVelocity), LIMITS.maxAngular.min, LIMITS.maxAngular.max),
    maxStepMs: clamp(finiteOr(source.maxStepMs ?? base.maxStepMs, base.maxStepMs), LIMITS.maxStep.min, LIMITS.maxStep.max),
  })
  RESOLVED_CONFIG_CACHE.set(source, resolved)
  return resolved
}

function sanitizeState(state: MotionState): MotionState {
  return {
    x: finiteOr(state.x, 0),
    y: finiteOr(state.y, 0),
    vx: finiteOr(state.vx, 0),
    vy: finiteOr(state.vy, 0),
    angularVelocity: finiteOr(state.angularVelocity, 0),
  }
}

function speedOf(state: MotionState): number {
  return Math.hypot(state.vx, state.vy)
}

/** 把 (vx, vy) 的长度夹到 maxSpeed；返回新速度对，不改入参。 */
function clampVelocity(vx: number, vy: number, maxSpeed: number): Readonly<{ vx: number; vy: number }> {
  const speed = Math.hypot(vx, vy)
  if (!Number.isFinite(speed) || speed <= maxSpeed || speed === 0) return { vx, vy }
  const scale = maxSpeed / speed
  return { vx: vx * scale, vy: vy * scale }
}

/** 一次积分的时间切片：等长子步，返回步数与每步秒数。 */
function sliceSteps(dtMs: number, config: PhysicsConfig): Readonly<{ steps: number; h: number }> {
  const totalMs = Math.min(dtMs, MAX_FRAME_MS)
  const steps = Math.max(1, Math.ceil(totalMs / config.maxStepMs))
  return { steps, h: totalMs / steps / 1000 }
}

export type IntegrateTowardOptions = Readonly<{
  /** 到点半径（DIP）：进入该半径后目标速度降为 0，避免来回抖动。 */
  arriveRadiusDip?: number
  /** 巡航速度系数 0–1（相对 maxSpeedDipPerSec）：MovementEngine 据此分 slow/normal/fast 档。 */
  speedScale?: number
}>

/**
 * 朝目标加速 + 阻尼推进一个真实步（dtMs 为真实时间）。
 *
 * 返回新状态，不修改入参；`dtMs<=0`、NaN/Infinity 或目标坏值一律原样返回
 * （渲染循环里不能因为一次坏 dt 把角色甩飞）。
 *
 * 速度伺服做法：把"期望速度"限制在
 *   ① 巡航速度（maxSpeed·speedScale）
 *   ② 剩余距离内能刹停的速度 √(2·a·s)
 * 两者较小值，再用"每子步速度变化 ≤ 加速度上限"逼近它。
 * 这样既不会冲过目标（②保证不越界），也不会一步从静止弹到巡航（加速度上限保证起停有重量）。
 */
export function integrateToward(
  state: MotionState,
  target: Readonly<{ x: number; y: number }>,
  dtMs: number,
  config: PhysicsConfig,
  options?: IntegrateTowardOptions,
): MotionState {
  if (!Number.isFinite(dtMs) || dtMs <= 0) return state
  if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) return state

  const cfg = resolvePhysicsConfig(config)
  const source = sanitizeState(state)
  const arriveRadius = Math.max(0, finiteOr(options?.arriveRadiusDip ?? 0, 0))
  const speedScale = clamp(finiteOr(options?.speedScale ?? 1, 1), 0, 1)

  const { steps, h } = sliceSteps(dtMs, cfg)
  const decay = Math.exp(-cfg.linearDampingPerSec * h)
  const angularDecay = Math.exp(-cfg.angularDampingPerSec * h)
  const maxDeltaV = cfg.maxAccelDipPerSec2 * h
  const cruiseSpeed = cfg.maxSpeedDipPerSec * speedScale

  let x = source.x
  let y = source.y
  let vx = source.vx
  let vy = source.vy
  let omega = clamp(source.angularVelocity, -cfg.maxAngularVelocity, cfg.maxAngularVelocity)

  for (let step = 0; step < steps; step += 1) {
    const dx = target.x - x
    const dy = target.y - y
    const distance = Math.hypot(dx, dy)

    let desiredVx = 0
    let desiredVy = 0
    if (distance > arriveRadius && distance > 1e-9) {
      const brakeSpeed = Math.sqrt(2 * cfg.maxAccelDipPerSec2 * Math.max(0, distance - arriveRadius))
      const desiredSpeed = Math.min(cruiseSpeed, brakeSpeed)
      desiredVx = (dx / distance) * desiredSpeed
      desiredVy = (dy / distance) * desiredSpeed
    }

    // 速度伺服（受加速度上限约束）：dv 是这一步允许的速度变化量。
    let dvx = desiredVx - vx
    let dvy = desiredVy - vy
    const deltaV = Math.hypot(dvx, dvy)
    if (deltaV > maxDeltaV && deltaV > 0) {
      const scale = maxDeltaV / deltaV
      dvx *= scale
      dvy *= scale
    }
    const steerAccelX = h > 0 ? dvx / h : 0
    vx += dvx
    vy += dvy

    // 精确指数阻尼：与子步切分无关（exp(-λh1)·exp(-λh2) = exp(-λ(h1+h2))）。
    vx *= decay
    vy *= decay
    const clamped = clampVelocity(vx, vy, cfg.maxSpeedDipPerSec)
    vx = clamped.vx
    vy = clamped.vy

    // 角速度：朝"转向侧倾"目标一阶伺服后夹在上限内；仅用于表现倾斜，不参与位移。
    const leanTarget = clamp(
      (-steerAccelX / cfg.maxAccelDipPerSec2) * cfg.maxAngularVelocity * ANGULAR_LEAN_GAIN,
      -cfg.maxAngularVelocity,
      cfg.maxAngularVelocity,
    )
    omega += (leanTarget - omega) * (1 - angularDecay)
    omega = clamp(omega, -cfg.maxAngularVelocity, cfg.maxAngularVelocity)

    // 半隐式欧拉：本步新速度推进位置。
    x += vx * h
    y += vy * h
  }

  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(omega)) {
    // 极端参数下的兜底：宁可停在原地，也不要把 NaN 写进 DOM/样式。
    return { x: source.x, y: source.y, vx: 0, vy: 0, angularVelocity: 0 }
  }
  return { x, y, vx, vy, angularVelocity: omega }
}

/**
 * 仅按速度与阻尼自由滑行（拖拽释放后的惯性/抛出），不朝任何目标加速。
 *
 * 与 integrateToward 同样使用等长子步 + 精确指数阻尼；撞墙反弹由 collision.ts 负责，
 * 本函数只做"速度衰减 + 位置推进"，因此被反复调用时不会积累误差。
 */
export function integrateFree(state: MotionState, dtMs: number, config: PhysicsConfig): MotionState {
  if (!Number.isFinite(dtMs) || dtMs <= 0) return state

  const cfg = resolvePhysicsConfig(config)
  const source = sanitizeState(state)

  const { steps, h } = sliceSteps(dtMs, cfg)
  const decay = Math.exp(-cfg.linearDampingPerSec * h)
  const angularDecay = Math.exp(-cfg.angularDampingPerSec * h)
  // 自由滑行的位置用**指数衰减的解析位移**而不是 v_after·h：
  //   ∫₀ʰ v₀·e^(-λt)dt = v₀·(1-e^(-λh))/λ
  // 各子步位移相加时按指数半群性质自动望远镜求和（Σ = v₀·(1-e^(-λT))/λ），
  // 因此"100ms 一大步"与"10×10ms 小步"结果几乎完全一致（只受速度上限裁剪影响）。
  const dampingDisplacementSec =
    cfg.linearDampingPerSec > 0 ? (1 - decay) / cfg.linearDampingPerSec : h

  let x = source.x
  let y = source.y
  let vx = source.vx
  let vy = source.vy
  let omega = clamp(source.angularVelocity, -cfg.maxAngularVelocity, cfg.maxAngularVelocity)

  for (let step = 0; step < steps; step += 1) {
    // 先按当前速度算本步位移（解析积分），再阻尼速度：与 integrateToward 的
    // 半隐式（先速度后位置）等效，但位移对子步切分不敏感。
    x += vx * dampingDisplacementSec
    y += vy * dampingDisplacementSec
    vx *= decay
    vy *= decay
    const clamped = clampVelocity(vx, vy, cfg.maxSpeedDipPerSec)
    vx = clamped.vx
    vy = clamped.vy
    omega = clamp(omega * angularDecay, -cfg.maxAngularVelocity, cfg.maxAngularVelocity)
  }

  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(omega)) {
    return { x: source.x, y: source.y, vx: 0, vy: 0, angularVelocity: 0 }
  }
  return { x, y, vx, vy, angularVelocity: omega }
}

/**
 * 从拖拽位移估算抛出速度（屏幕 DIP/秒）。
 *
 * 只用"最后一次采样往前 120ms"窗口内的样本做平均速度：
 * - 拖拽开始时用户常常先慢后快，用整段平均会低估松手瞬间的手速；
 * - 只看最近一段又会被单帧抖动放大，所以取窗口内首尾平均；
 * - 结果按 maxSpeedDipPerSec 裁剪，防止一次丢帧产生 10000 DIP/秒 的"炮弹"。
 *
 * 样本不足（<2 个有效点）、时间基线太短或数值非法时返回 {0,0}：宁可不甩出去，不要瞬移。
 */
export function estimateThrowVelocity(
  samples: readonly Readonly<{ x: number; y: number; tMs: number }>[],
  config: PhysicsConfig,
): Readonly<{ vx: number; vy: number }> {
  const cfg = resolvePhysicsConfig(config)
  const points: Readonly<{ x: number; y: number; tMs: number }>[] = []
  for (const sample of samples) {
    if (Number.isFinite(sample.x) && Number.isFinite(sample.y) && Number.isFinite(sample.tMs)) {
      points.push({ x: sample.x, y: sample.y, tMs: sample.tMs })
    }
  }
  if (points.length < 2) return { vx: 0, vy: 0 }

  const last = points[points.length - 1]
  // 从末尾往前收集仍在窗口内的最早样本；窗口终点取"最后一次采样"而不是墙钟，
  // 这样本函数保持无时钟依赖、可单测。
  let firstIndex = points.length - 1
  for (let index = points.length - 2; index >= 0; index -= 1) {
    if (last.tMs - points[index].tMs <= THROW_WINDOW_MS) firstIndex = index
    else break
  }
  if (firstIndex >= points.length - 1) return { vx: 0, vy: 0 }

  const first = points[firstIndex]
  const baselineMs = last.tMs - first.tMs
  if (!(baselineMs >= MIN_THROW_BASELINE_MS)) return { vx: 0, vy: 0 }

  const seconds = baselineMs / 1000
  const clamped = clampVelocity((last.x - first.x) / seconds, (last.y - first.y) / seconds, cfg.maxSpeedDipPerSec)
  if (!Number.isFinite(clamped.vx) || !Number.isFinite(clamped.vy)) return { vx: 0, vy: 0 }
  return { vx: clamped.vx, vy: clamped.vy }
}

/** 供 MovementEngine 判定"是否在动"的辅助；导出是为了避免两处各写一套阈值。 */
export function motionSpeed(state: MotionState): number {
  return speedOf(state)
}
