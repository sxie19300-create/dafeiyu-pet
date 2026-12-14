// 固定步长模拟时钟（SPECIFICATION 第 7 章）。
//
// 为什么不用 setInterval / 定时器：生命模拟必须能被确定性地复现（第 7.2 节"虚拟时间注入"、
// AGENTS.md 5.2），而定时器回调次数受事件循环抖动、休眠唤醒、调试断点影响，同一输入得不到同一
// 输出。本类因此只维护"上次推进到哪个真实时刻"和"不足一步的模拟时间余量"，由调用方（Main 的
// 轮询循环）驱动 `advance()` / `advanceTo()`；测试直接喂墙钟数值，不需要任何真实等待。
//
// 两个时间域必须分清：
//   - 真实时间（wall clock）：调用方给的 wallNowMs，生产中是 Date.now()，测试中由注入时钟决定。
//   - 模拟时间（sim time）：simTimeMs，只按 tickIntervalMs 的整数倍前进，永不回退。
//   - 倍速 timeScale = 真实 1 秒推进多少个模拟步，因此一个模拟步消耗真实时间
//     tickIntervalMs / timeScale 毫秒。tickIntervalMs 取默认 1000 时，timeScale 1 / 10 / 60
//     分别等价于"真实 1 秒 / 0.1 秒 / 1/60 秒推进一步"。
//
// 累加器记账在**模拟时间**域（pendingSimMs += 经过的真实时间 × timeScale），而不是真实时间域。
// 为什么：真实余量在改倍速时会被按新倍速重新解释——1 倍速下攒了 500ms 余量、切到 60 倍速后
// 会一次性冒出 30 步（被上限截断成突发补帧）。按模拟时间记账则"过去的时间按当时的倍速结算"，
// 改倍速只影响之后经过的真实时间，不会产生突发。
//
// TickContext.deltaMs 的最终语义：**模拟时间增量，恒等于 tickIntervalMs**。
//   为什么不能是真实增量：消费方（LifeEngine / EmotionEngine / 昼夜节律）都按模拟时间结算需求与
//   权重。若把真实增量交给它们，60 倍速下每步只有 16.7ms 真实时间，需求变化就慢了 60 倍，
//   "时间倍速"等于失效。需要真实增量的调用方（调度、追赶诊断）读同一条目的 realDeltaMs
//   （恒等于 tickIntervalMs / timeScale），两个时间域不会混用。

export type SimulationClockConfig = Readonly<{
  /** 一个模拟步对应的模拟时间（ms），默认 1000。 */
  tickIntervalMs: number
  /** 真实 1 秒推进多少个模拟步：1 / 10 / 60；也接受任意正数，便于测试与调试。 */
  timeScale: number
  /** 单次 advanceTo 最多产出的步数，默认 5；超出部分丢弃并计入 droppedSteps。 */
  maxCatchUpSteps: number
  /** 初始模拟时间（ms，默认 0）：从持久化状态恢复时注入，避免重启后模拟时间倒流。 */
  initialSimTimeMs?: number
}>

export type TickContext = Readonly<{
  /** 第几个模拟步，从 1 开始；推进前为 0。 */
  stepIndex: number
  /** 本步执行后的模拟时间（ms）；不变式 simTimeMs === stepIndex * tickIntervalMs。 */
  simTimeMs: number
  /** 本步消耗的模拟时间（ms），恒等于 tickIntervalMs。 */
  deltaMs: number
  /** 本步消耗的真实时间（ms），恒等于 tickIntervalMs / timeScale。 */
  realDeltaMs: number
}>

export const DEFAULT_SIMULATION_CLOCK_CONFIG: SimulationClockConfig = {
  tickIntervalMs: 1000,
  timeScale: 1,
  maxCatchUpSteps: 5,
}

/**
 * 浮点累加的相对容差。
 *
 * 倍速折算经常产生非整数（1000 × 60 / 1000 之外的组合），pendingSimMs / tickIntervalMs 可能
 * 落在 3.9999999999999996 一侧，直接 floor 会平白少一步。用相对容差把"本该整除"的情况抬回
 * 整数；1e-9 步的误差远小于任何有意义的调度精度。
 */
const STEP_EPSILON_RATIO = 1e-9

// ---------------------------------------------------------------- 校验

function assertPositiveFinite(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`[simulation-clock] ${field} 必须是有限正数，收到 ${String(value)}`)
  }
}

function assertConfig(config: SimulationClockConfig): void {
  assertPositiveFinite('tickIntervalMs', config.tickIntervalMs)
  assertPositiveFinite('timeScale', config.timeScale)
  assertPositiveFinite('maxCatchUpSteps', config.maxCatchUpSteps)
  if (!Number.isInteger(config.maxCatchUpSteps)) {
    throw new RangeError(
      `[simulation-clock] maxCatchUpSteps 必须是正整数（步数不能是小数），收到 ${String(config.maxCatchUpSteps)}`,
    )
  }
}

// ---------------------------------------------------------------- 时钟

export class SimulationClock {
  private configValue: SimulationClockConfig
  /** 墙钟来源；只在 advance() 里使用，注入后测试无需 mock Date.now。 */
  private readonly clock: () => number
  /** 上次推进到的真实时刻；null 表示"尚未建立基准"（刚构造或刚恢复）。 */
  private lastWallMs: number | null = null
  /** 不足一步的模拟时间余量（ms），跨多次 advanceTo 累积；按模拟时间域记账。 */
  private pendingSimMs = 0
  private simMs = 0
  private stepCounter = 0
  private readonly pauses = new Set<'manual' | 'system'>()
  private dropped = 0
  private regressions = 0

  constructor(config: Partial<SimulationClockConfig> = {}, now: () => number = Date.now) {
    const initialSimTimeMs = config.initialSimTimeMs ?? 0
    if (typeof initialSimTimeMs !== 'number' || !Number.isFinite(initialSimTimeMs) || initialSimTimeMs < 0) {
      throw new RangeError(`[simulation-clock] initialSimTimeMs 必须是非负有限数，收到 ${String(initialSimTimeMs)}`)
    }
    const merged: SimulationClockConfig = {
      tickIntervalMs: config.tickIntervalMs ?? DEFAULT_SIMULATION_CLOCK_CONFIG.tickIntervalMs,
      timeScale: config.timeScale ?? DEFAULT_SIMULATION_CLOCK_CONFIG.timeScale,
      maxCatchUpSteps: config.maxCatchUpSteps ?? DEFAULT_SIMULATION_CLOCK_CONFIG.maxCatchUpSteps,
    }
    assertConfig(merged)
    if (typeof now !== 'function') {
      throw new TypeError('[simulation-clock] now 必须是返回毫秒时间戳的函数')
    }
    this.configValue = Object.freeze(merged)
    this.clock = now
    this.simMs = initialSimTimeMs
    this.stepCounter = Math.floor(initialSimTimeMs / merged.tickIntervalMs)
  }

  /**
   * 推进到给定真实时刻，返回本次应执行的固定步长列表（可能为空）。
   *
   * 规则：
   *   - 首次调用只建立基准，不产出步（否则会把进程启动前的墙钟时间算成模拟时间）。
   *   - 不足一步的模拟时间留到下次，绝不为"凑整"改变步长；改倍速不会重算已过去的时间。
   *   - 单次最多产出 maxCatchUpSteps 步；余下的整步**直接丢弃**并计入 droppedSteps。
   *     为什么丢弃而不是排队：长挂起（睡眠、调试断点）后如果排队补帧，模拟会在几毫秒内
   *     跑掉几小时的生命时间，需求曲线与行为时序全部失真；宁可少算，也不允许"疯狂补帧"。
   *   - wallNowMs 回退（墙钟被校正/回跳）视为无推进：不产生负 delta、simTimeMs 不回退，
   *     只记 clockRegressions 并把基准改到回退后的新时刻，避免后续每次调用都判回退。
   *   - 暂停期间返回空数组，不累积任何待补步。
   *
   * @param wallNowMs 单调递增的真实毫秒时间戳（生产：Date.now()）。
   */
  advanceTo(wallNowMs: number): TickContext[] {
    if (typeof wallNowMs !== 'number' || !Number.isFinite(wallNowMs)) {
      throw new RangeError(`[simulation-clock] wallNowMs 必须是有限数，收到 ${String(wallNowMs)}`)
    }
    // 暂停：丢弃不足一步的余量，不建立待补队列；恢复后从新基准重新起算（不补暂停期间）。
    if (this.paused) {
      this.pendingSimMs = 0
      return []
    }
    if (this.lastWallMs === null) {
      this.lastWallMs = wallNowMs
      return []
    }

    const elapsedRealMs = wallNowMs - this.lastWallMs
    if (elapsedRealMs < 0) {
      this.regressions += 1
      this.lastWallMs = wallNowMs
      return []
    }
    this.lastWallMs = wallNowMs
    // 经过的真实时间按**当前**倍速折算成模拟时间，再统一按 tickIntervalMs 结算整步。
    this.pendingSimMs += elapsedRealMs * this.configValue.timeScale

    const tickIntervalMs = this.configValue.tickIntervalMs
    const dueSteps = Math.floor(this.pendingSimMs / tickIntervalMs + STEP_EPSILON_RATIO)
    if (dueSteps <= 0) return []

    const steps = Math.min(dueSteps, this.configValue.maxCatchUpSteps)
    this.dropped += dueSteps - steps
    // 扣除**全部**整步的时间（含被丢弃的那些），只留下不足一步的余量；
    // 否则被丢弃的时间会在下次调用里再次变成 dueSteps，形成无限追赶。
    this.pendingSimMs = Math.max(0, this.pendingSimMs - dueSteps * tickIntervalMs)

    const realStepMs = this.stepRealMs
    const ticks: TickContext[] = []
    for (let index = 0; index < steps; index += 1) {
      this.stepCounter += 1
      this.simMs += tickIntervalMs
      ticks.push(Object.freeze({
        stepIndex: this.stepCounter,
        simTimeMs: this.simMs,
        // 模拟时间增量恒等于 tickIntervalMs，与倍速无关：倍速只改变"多久走到下一步"。
        deltaMs: tickIntervalMs,
        realDeltaMs: realStepMs,
      }))
    }
    return ticks
  }

  /** 生产用便捷入口：以注入的墙钟推进一次（等价于 advanceTo(now())）。 */
  advance(): TickContext[] {
    return this.advanceTo(this.clock())
  }

  /** 暂停：之后 advanceTo 一律返回空数组；不足一步的余量丢弃。 */
  pause(reason: 'manual' | 'system' = 'manual'): void {
    this.pauses.add(reason)
    this.pendingSimMs = 0
    this.lastWallMs = null
  }

  /**
   * 恢复：清空基准，下一次 advanceTo 只建立新基准。
   * 这样暂停期间经过的真实时间不会被当作"待补步"补上（第 7.3 节同一原则：
   * 没发生的生活不补算）。
   */
  resume(reason: 'manual' | 'system' = 'manual'): void {
    if (!this.pauses.delete(reason)) return
    this.pendingSimMs = 0
    this.lastWallMs = null
  }

  get paused(): boolean {
    return this.pauses.size > 0
  }

  /** 已推进的模拟时间（ms），单调不减。 */
  get simTimeMs(): number {
    return this.simMs
  }

  /** 已推进的模拟步数，从 0 开始。 */
  get stepIndex(): number {
    return this.stepCounter
  }

  /** 因超过 maxCatchUpSteps 被丢弃的步数（诊断用；正常运行时长期 >0 说明调度被长时间挂起）。 */
  get droppedSteps(): number {
    return this.dropped
  }

  /** 墙钟回退次数（诊断用；非 0 说明系统时间被校正或测试注入了倒序时间）。 */
  get clockRegressions(): number {
    return this.regressions
  }

  /** 当前一个模拟步消耗的真实时间（ms）。 */
  get stepRealMs(): number {
    return this.configValue.tickIntervalMs / this.configValue.timeScale
  }

  get config(): SimulationClockConfig {
    return this.configValue
  }

  /**
   * 修改倍速。已推进的模拟时间与步数不回退；不足一步的**模拟**余量保留，因此改倍速不会把
   * 旧倍速下攒的余量按新倍速放大成突发补帧。
   */
  setTimeScale(scale: number): void {
    assertPositiveFinite('timeScale', scale)
    this.configValue = Object.freeze({ ...this.configValue, timeScale: scale })
  }
}
