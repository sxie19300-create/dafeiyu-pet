// LifeEngine：需求数值与生活节律的唯一维护者（SPECIFICATION 8.1 / 8.2 / 8.4、7.3）。
//
// 职责边界（强制架构规则 2.2-2）：本模块只回答"过了这么多模拟时间以后，四项需求应该是多少"。
// 它不决定当前 Activity、不执行动作、不写任何 BehaviorState，因此**不 import BehaviorEngine**，
// 也不认识 StateManager：调用方把需求快照整体写回权威状态（state-manager.apply 的 needs 必须
// 给完整对象，且越界会抛错而不是 clamp）。所有输出都已夹在 bounds 内，写回不会触发校验错误。
//
// 三个时间域的分工（第 7 章）：真实经过多久由 SimulationClock 决定；本模块只消费
// deltaMs = 模拟时间增量（恒等于 tickIntervalMs），并按"每模拟小时多少点"的速率换算。
// 所以倍速只改变"多久走到下一步"，不改变每一步的数值语义；60 倍速跑 6 小时就是 21600 步，
// 逐步累加的结果与 1 倍速跑同样多的模拟步完全一致（可单测、可回放）。
//
// 为什么每一步都要夹到 maxStepDelta：单步上限是"防跳变"保险。倍速切换、调试单步、离线结算
// 接错线，都可能送来一个远大于 tickIntervalMs 的 deltaMs；需求一步从 0 跳到 100 会让行为评分、
// 动画与事件全部失真，宁可少算这一步。
//
// 为什么要往返夹边界而不是累加后一次性 clamp：每一步都落在 [min,max] 内，才能保证下游
// （BehaviorEngine 的阈值判定、pressure 摘要）读到的一定是合法值；最后的 clamp 只处理
// "上一步恰好贴着边界"的情况。

import type { BehaviorState } from '../../../../src/shared/contracts.js'
import type { Rng } from './rng.js'

// ---------------------------------------------------------------- 公共类型

/** 四项核心需求（SPEC 8.2），默认 0–100 连续值。 */
export type LifeNeeds = Readonly<{
  energy: number
  curiosity: number
  boredom: number
  socialNeed: number
}>

/** 四张速率表的键集与 LifeNeeds 一致：单位是"需求点 / 模拟小时"。 */
export type LifeRateTable = Readonly<{
  energy: number
  curiosity: number
  boredom: number
  socialNeed: number
}>

/** 需求边界（闭区间）。 */
export type LifeNeedsBounds = Readonly<{ min: number; max: number }>

/** 四项需求的固定键序：所有需要按字段遍历的地方都用它，避免不同函数里顺序漂移。 */
const NEED_KEYS: readonly (keyof LifeNeeds)[] = ['energy', 'curiosity', 'boredom', 'socialNeed'] as const

/** 空的活动增量：休息/睡眠时不再叠加活动结算。 */
const EMPTY_ACTIVITY_DELTA: Readonly<Partial<LifeNeeds>> = Object.freeze({})

export type LifeEngineConfig = Readonly<{
  /** 每模拟小时的基础变化速率（可正可负）：清醒时 energy 缓慢下降，其余三项缓慢上升。 */
  rates: LifeRateTable
  /** 睡眠/休息时的速率覆盖：energy 回升，其余三项显著变慢。 */
  sleepRates: LifeRateTable
  /** 昼夜节律倍率表：24 个元素，index = 本地小时，乘在"速率 × 时长"上。 */
  circadian: readonly number[]
  /** 单步最大变化量（需求点），防止倍速/大 dt 跳变。 */
  maxStepDelta: number
  /** 需求边界；输入与输出都会被夹到该区间。 */
  bounds: LifeNeedsBounds
  /** 睡眠判定的精力阈值：只用于"选哪张速率表"，绝不改变行为状态。 */
  sleepEnergyThreshold: number
  /**
   * 活动对需求的影响（每模拟小时的增量，可正可负）。
   *
   * 为什么必须有这张表：只靠基础速率时，玩耍/探索/社交永远不会"消耗"对应需求，需求单调上涨会让
   * BehaviorEngine 一直选同一个活动（实测 6 小时里 play 占 90%），那就不叫自主生活了。
   * 表里只写"行为 → 需求增量"，不参与任何行为决策（决策仍只在 BehaviorEngine）。
   */
  activityDeltas: Readonly<Record<BehaviorState, Readonly<Partial<LifeNeeds>>>>
}>

export type LifeSnapshot = Readonly<{
  needs: LifeNeeds
  /** 本步实际睡眠判定的结果（true = 按睡眠速率结算），供记录与测试。 */
  resting: boolean
  /** 本步使用的节律倍率。 */
  circadianFactor: number
  simTimeMs: number
  /** 累计睡眠/休息模拟时长（ms，SPEC 8.1）。 */
  cumulativeSleepMs: number
  /** 累计清醒活动模拟时长（ms，SPEC 8.1）。 */
  cumulativeAwakeMs: number
}>

export type LifeStepInput = Readonly<{
  needs: LifeNeeds
  /** 只读：sleep / rest 时用睡眠速率；本模块不会改写它。 */
  behavior: BehaviorState
  simTimeMs: number
  /** 模拟时间增量（= tickIntervalMs），不是真实增量。 */
  deltaMs: number
  /** 本地小时 0–23（可带小数，取整到所在小时）；越界视为上游时钟异常。 */
  hourOfDay: number
}>

/** 供 BehaviorEngine 消费的"需求压力"摘要，全部 0–1。 */
export type LifePressure = Readonly<{
  /** 精力越低越大（energy = min → 1，energy = max → 0）。 */
  exhaustion: number
  curiosity: number
  boredom: number
  loneliness: number
}>

/** 离线有界恢复的输入（Phase 6 持久化接线用）。 */
export type LifeSettleInput = Readonly<{
  /** 关闭时冻结的需求。 */
  needs: LifeNeeds
  /** 上次停机时刻（墙钟 ms）。 */
  lastShutdownAt: number
  /** 本次启动时刻（墙钟 ms）。 */
  now: number
  /** 离线结算时长上限（ms），默认 DEFAULT_OFFLINE_MAX_MS（2 小时）。 */
  maxOfflineMs?: number
  /** 关闭前的行为状态（SPEC 7.3），用于重启后行为衔接与诊断。 */
  shutdownBehavior?: BehaviorState
  /** 关闭前累计模拟时间（ms），结算快照原样保留，不再清零。 */
  simTimeMs?: number
  /** 历史累计睡眠/清醒时长（ms），离线结算会顺带累加睡眠时长。 */
  cumulativeSleepMs?: number
  cumulativeAwakeMs?: number
}>

// ---------------------------------------------------------------- 默认配置

const MS_PER_HOUR = 3_600_000
const HOURS_PER_DAY = 24

/** 离线结算默认上限：2 小时（SPEC 7.3「默认最大离线恢复时长为 2 小时，可配置」）。 */
export const DEFAULT_OFFLINE_MAX_MS = 7_200_000

/**
 * 昼夜节律倍率表：index = 本地小时，值 = 该小时的"生活节奏倍率"。
 *
 * 为什么用一张表而不是一堆 if：SPEC 8.4 明确"以上不是强制时间表，只影响行为权重"，而表本身
 * 就是这份意图的唯一事实来源——要调整作息改这里，不要在算式里塞魔法数。
 * 表里能直接读出的意图：
 *   - 02–06 深睡段倍率最低（0.35–0.45）：精力消耗最慢、好奇心/无聊几乎不涨；
 *   - 09–11、14–17 白天活跃段倍率最高（1.15–1.2）：好奇心、无聊感上升最快；
 *   - 12–14 午休与 22–02 夜间逐步衰减，形成"一天两个波峰"的自然节奏；
 *   - 全表恒正：倍率若为负会把"想探索"算成"不想探索"，那是配置错误而不是边界情况。
 */
export const DEFAULT_CIRCADIAN: readonly number[] = Object.freeze([
  0.6, // 00:00 入睡后段
  0.5, // 01:00
  0.4, // 02:00 深睡开始
  0.35, // 03:00 深睡，节奏最慢
  0.35, // 04:00 深睡
  0.45, // 05:00 深睡末端
  0.7, // 06:00 起床，节奏回升
  0.9, // 07:00
  1.0, // 08:00 完全清醒
  1.15, // 09:00 探索/观察时段
  1.2, // 10:00
  1.2, // 11:00
  0.9, // 12:00 午休，节奏放慢
  0.85, // 13:00 午休
  1.15, // 14:00 下午活跃
  1.2, // 15:00
  1.15, // 16:00
  1.05, // 17:00
  1.0, // 18:00 活动与社交
  0.95, // 19:00
  0.85, // 20:00 活动减少
  0.75, // 21:00
  0.65, // 22:00 夜间
  0.6, // 23:00
])

/**
 * V1 默认生活参数。数值以"一天"为尺度校准：
 *   - 清醒 energy -4/h：从 100 掉到行为引擎的 lowEnergy(20) 约需 20 小时，够撑过一天；
 *   - 清醒 curiosity +4 / boredom +3 / socialNeed +2.5：缓慢上升，一天之内才推到高位，
 *     不会几十分钟就顶满（真正的下降由 Phase 5 的互动/活动结算，LifeEngine 只负责自然积累）；
 *   - 睡眠 energy +20/h：睡满 5 小时回满，睡一夜足够恢复；其余三项 +0.4~0.8/h（约慢 5–10 倍）；
 *   - maxStepDelta 1.5：正常 1000ms 步长下每步约 0.001 点，1.5 只在大 dt 时才生效；
 *   - sleepEnergyThreshold 15：低于它即使行为状态还没切到 sleep，也按休息速率结算，
 *     避免"行为引擎还没来得及睡、精力就先见底"的窗口（只影响速率，不改行为状态）。
 */
export const DEFAULT_LIFE_CONFIG: LifeEngineConfig = freezeConfig({
  rates: { energy: -4, curiosity: 4, boredom: 3, socialNeed: 2.5 },
  sleepRates: { energy: 20, curiosity: 0.8, boredom: 0.4, socialNeed: 0.5 },
  circadian: DEFAULT_CIRCADIAN,
  maxStepDelta: 1.5,
  bounds: { min: 0, max: 100 },
  sleepEnergyThreshold: 15,
  // 活动结算：让"玩/探索/社交/休息"各自消耗或补充对应的需求，
  // 否则需求只会单调上涨，行为引擎会永远选同一个活动（实测 6 小时 play 占 90%）。
  // 数值以"1 小时该活动能缓解多少点"为口径，量级与基础速率同阶。
  activityDeltas: {
    idle: {},
    wander: { energy: -3, boredom: -5, curiosity: -1 },
    explore: { energy: -5, curiosity: -14, boredom: -5 },
    play: { energy: -6, boredom: -12, curiosity: 2 },
    rest: { energy: 6, boredom: 1, socialNeed: 0.5 },
    sleep: {},
    approach: { energy: -2, socialNeed: -16, curiosity: 1 },
  },
})

/**
 * 兜底需求：与 state-manager 的 DEFAULT_CORE_STATE.needs 保持一致。
 * 为什么需要它：任何一步都没结算过（例如启动第一步就收到 NaN）时，step 必须返回"上次值"，
 * 而"上次"总得有个起点。这里不 import StateManager 是为了守住分层（service 不依赖 state 容器），
 * 代价是初值重复了一份——单元测试里断言两者相等，防止两处漂移。
 */
const FALLBACK_NEEDS: LifeNeeds = Object.freeze({
  energy: 80,
  curiosity: 60,
  boredom: 20,
  socialNeed: 40,
})

// ---------------------------------------------------------------- LifeEngine

/**
 * 需求模拟器。唯一内部状态是"上一次快照"（只为非法输入兜底），权威需求仍由 StateManager 持有。
 *
 * 用法（Main 每个 TickContext 调一次）：
 *   const snapshot = life.step({ needs: state.needs, behavior: behavior.state,
 *                                simTimeMs: tick.simTimeMs, deltaMs: tick.deltaMs, hourOfDay })
 *   // 需要时再整体写回：stateManager.apply({ needs: snapshot.needs }, 'life-tick')
 */
export class LifeEngine {
  private readonly configValue: LifeEngineConfig
  /** 与 config.circadian 同一引用，单独存一份只为少一次嵌套属性查找。 */
  private readonly circadian: readonly number[]
  /**
   * 个体差异倍率 ∈ [0.95, 1.05]。
   *
   * 只在构造时用注入的 rng 取样一次：每一步都取随机数会让需求变成噪声，同输入不再同输出，
   * 日志里也没法复述"这一步为什么涨了 0.37"。未注入 rng 时恒为 1，默认配置保持精确可预期
   * （集成方若要求零差异，构造时不传 rng 即可）。
   */
  private readonly temperament: number
  /** 上一次成功结算的快照；非法输入时原样返回它（"安全返回上次值"）。 */
  private lastSnapshot: LifeSnapshot
  private sleepMs = 0
  private awakeMs = 0

  constructor(
    config?: Partial<LifeEngineConfig>,
    rng?: Rng,
    initialTotals?: Readonly<{ cumulativeSleepMs?: number; cumulativeAwakeMs?: number }>,
  ) {
    this.configValue = resolveConfig(config)
    this.circadian = this.configValue.circadian
    this.temperament = rng === undefined ? 1 : temperamentFrom(rng)
    this.sleepMs =
      typeof initialTotals?.cumulativeSleepMs === 'number' &&
      Number.isFinite(initialTotals.cumulativeSleepMs) &&
      initialTotals.cumulativeSleepMs >= 0
        ? initialTotals.cumulativeSleepMs
        : 0
    this.awakeMs =
      typeof initialTotals?.cumulativeAwakeMs === 'number' &&
      Number.isFinite(initialTotals.cumulativeAwakeMs) &&
      initialTotals.cumulativeAwakeMs >= 0
        ? initialTotals.cumulativeAwakeMs
        : 0
    this.lastSnapshot = createSnapshot(FALLBACK_NEEDS, false, 1, 0, this.sleepMs, this.awakeMs)
  }

  get cumulativeSleepMs(): number {
    return this.sleepMs
  }

  get cumulativeAwakeMs(): number {
    return this.awakeMs
  }

  get config(): LifeEngineConfig {
    return this.configValue
  }

  /**
   * 推进一个模拟步，返回新的需求快照。
   *
   * 纯函数式：不修改入参、不写 StateStore、不碰 BehaviorState；同样的输入序列必然给出同样的输出。
   * 非法输入（NaN、负/零 deltaMs、越界小时、非法 simTimeMs）一律"这一步不结算"，
   * 原样返回上一次快照，绝不把 NaN 或半个状态交给下游。
   */
  step(input: LifeStepInput): LifeSnapshot {
    const normalized = normalizeStep(input, this.configValue.bounds)
    if (normalized === null) return this.lastSnapshot

    const { needs, behavior, simTimeMs, deltaMs, hourOfDay } = normalized
    // 睡眠判定只用于"选哪张速率表"：它不改变行为状态（只有 BehaviorEngine 能改）。
    const resting =
      isRestingBehavior(behavior) || needs.energy <= this.configValue.sleepEnergyThreshold
    const rates = resting ? this.configValue.sleepRates : this.configValue.rates
    const circadianFactor = this.circadian[hourOfDay]
    const hours = deltaMs / MS_PER_HOUR
    const bounds = this.configValue.bounds
    // 活动增量只在"真的在做这个活动"时结算：休息/低精力走速率表时不再叠加活动增量，
    // 避免出现"躺着玩耍"这种口是心非的结算。
    const activity = resting ? EMPTY_ACTIVITY_DELTA : (this.configValue.activityDeltas[behavior] ?? EMPTY_ACTIVITY_DELTA)
    const stepDelta = (rate: number, extra = 0): number =>
      clampStepDelta((rate + extra) * hours * circadianFactor * this.temperament, this.configValue.maxStepDelta)

    const next: LifeNeeds = {
      energy: clampToBounds(needs.energy + stepDelta(rates.energy, activity.energy ?? 0), bounds),
      curiosity: clampToBounds(needs.curiosity + stepDelta(rates.curiosity, activity.curiosity ?? 0), bounds),
      boredom: clampToBounds(needs.boredom + stepDelta(rates.boredom, activity.boredom ?? 0), bounds),
      socialNeed: clampToBounds(needs.socialNeed + stepDelta(rates.socialNeed, activity.socialNeed ?? 0), bounds),
    }
    if (resting) this.sleepMs += deltaMs
    else this.awakeMs += deltaMs
    const snapshot = createSnapshot(next, resting, circadianFactor, simTimeMs, this.sleepMs, this.awakeMs)
    this.lastSnapshot = snapshot
    return snapshot
  }

  /**
   * 供 BehaviorEngine 用的"需求压力"摘要（0–1），不修改任何状态。
   *
   * 为什么只做归一化、不在这里判阈值：阈值语义属于行为评分（9.3 的 energy<20、curiosity>70…），
   * 由 BehaviorEngine 的 thresholds 定义。LifeEngine 重复一套阈值会让"到底谁说了算"变成两处真相。
   */
  pressure(snapshot: LifeSnapshot): LifePressure {
    const { min, max } = this.configValue.bounds
    const span = max - min
    const unitOf = (value: number): number => {
      if (!Number.isFinite(value)) return 0
      return clampBetween((value - min) / span, 0, 1)
    }
    return Object.freeze({
      // 精力是"越低越有压力"的项，所以取反；NaN 坏数据按"无压力"处理，避免把损坏值放大成最想睡。
      exhaustion: Number.isFinite(snapshot.needs.energy)
        ? clampBetween((max - snapshot.needs.energy) / span, 0, 1)
        : 0,
      curiosity: unitOf(snapshot.needs.curiosity),
      boredom: unitOf(snapshot.needs.boredom),
      loneliness: unitOf(snapshot.needs.socialNeed),
    })
  }

  /**
   * 离线有界恢复（SPEC 7.3）：把离线期整体按"休息"结算，返回结算后的快照。
   *
   * 纯函数：不推进模拟时钟、不改 this.lastSnapshot、不写持久化。Phase 6 在启动时调用一次，
   * 再把结果整体写回 StateManager。
   */
  settleOffline(input: LifeSettleInput): LifeSnapshot {
    return settleOfflineWith(this.configValue, input)
  }
}

/**
 * 离线有界恢复的独立版本（使用 DEFAULT_LIFE_CONFIG）。
 *
 * 与 LifeEngine#settleOffline 等价，单独导出是为了让持久化层（Phase 6）在还没有实例化
 * LifeEngine 之前就能先算"这一觉睡了多久"，也方便单测直接钉住结算规则。
 */
export function settleOffline(input: LifeSettleInput): LifeSnapshot {
  return settleOfflineWith(DEFAULT_LIFE_CONFIG, input)
}

// ---------------------------------------------------------------- 离线结算

/**
 * 离线结算的真实规则：
 *   1. 只结算 [lastShutdownAt, now]，且时长夹到 maxOfflineMs（默认 2 小时）；
 *   2. 按 sleepRates.energy 回升精力，再夹回 bounds（"只回升有限精力"）；
 *   3. curiosity / boredom / socialNeed 一律保持不变：离线期间没有发生任何互动，
 *      把"用户关机"结算成"更无聊、更想社交"等于用惩罚逼用户别关机（SPEC 7.3 第 6 条）；
 *   4. 不推进模拟时钟（第 7.3 节"不补发错过的日常行为"），因此快照 simTimeMs 固定为 0。
 *
 * 为什么这里不用 maxStepDelta：maxStepDelta 约束的是"一个 tick 内"的变化；离线结算是一整段
 * 被 2 小时上限约束的休息。若套用单步上限，睡满一夜也只回 1.5 点精力，等于没恢复。
 * 有界性由 maxOfflineMs 与 bounds 共同保证。
 */
function settleOfflineWith(config: LifeEngineConfig, input: LifeSettleInput): LifeSnapshot {
  const bounds = config.bounds
  const needs: LifeNeeds = {
    energy: sanitizeNeed(input.needs.energy, bounds),
    curiosity: sanitizeNeed(input.needs.curiosity, bounds),
    boredom: sanitizeNeed(input.needs.boredom, bounds),
    socialNeed: sanitizeNeed(input.needs.socialNeed, bounds),
  }
  const offlineMs = offlineDuration(input)
  // 只回升、不倒扣：即使配置里 sleepRates.energy 被写成负数（配置错误），"关机休息"也不该扣精力。
  const recovery = Math.max(0, config.sleepRates.energy * (offlineMs / MS_PER_HOUR))
  const energy = clampToBounds(needs.energy + recovery, bounds)
  const simTimeMs =
    typeof input.simTimeMs === 'number' && Number.isFinite(input.simTimeMs) && input.simTimeMs >= 0
      ? input.simTimeMs
      : 0
  const baseSleep =
    typeof input.cumulativeSleepMs === 'number' && Number.isFinite(input.cumulativeSleepMs) && input.cumulativeSleepMs >= 0
      ? input.cumulativeSleepMs
      : 0
  const baseAwake =
    typeof input.cumulativeAwakeMs === 'number' && Number.isFinite(input.cumulativeAwakeMs) && input.cumulativeAwakeMs >= 0
      ? input.cumulativeAwakeMs
      : 0
  return createSnapshot({ ...needs, energy }, true, 1, simTimeMs, baseSleep + offlineMs, baseAwake)
}

/**
 * 实际可结算的离线时长（ms）。
 * 时钟回拨（lastShutdownAt > now）与坏数据一律按 0 结算：宁可"这一觉没睡"，也不要算出负恢复量。
 */
function offlineDuration(input: LifeSettleInput): number {
  const { lastShutdownAt, now } = input
  if (!Number.isFinite(lastShutdownAt) || !Number.isFinite(now)) return 0
  const elapsed = now - lastShutdownAt
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0
  const requested = input.maxOfflineMs
  const cap =
    requested !== undefined && Number.isFinite(requested) && requested > 0
      ? requested
      : DEFAULT_OFFLINE_MAX_MS
  return Math.min(elapsed, cap)
}

// ---------------------------------------------------------------- 纯函数辅助

/** 睡眠/休息判定的唯一依据是行为状态本身；本模块只读它，绝不写。 */
function isRestingBehavior(behavior: BehaviorState): boolean {
  return behavior === 'sleep' || behavior === 'rest'
}

/**
 * 单步上限。NaN 直接归零（"这一步不动"），±Infinity 收到上限内：
 * 极端配置下 rate × hours 可能溢出，但绝不能让 NaN 流进权威需求。
 */
function clampStepDelta(value: number, limit: number): number {
  if (Number.isNaN(value)) return 0
  if (value > limit) return limit
  if (value < -limit) return -limit
  return value
}

function clampToBounds(value: number, bounds: LifeNeedsBounds): number {
  return Math.min(bounds.max, Math.max(bounds.min, value))
}

/**
 * 离线结算入参可能来自损坏的持久化快照：非有限值回退到区间中点。
 * 为什么是中点：坏掉的一项不该把宠物永久按在"精力 0 / 需求 100"的极端状态上，中性值最不打扰。
 */
function sanitizeNeed(value: number, bounds: LifeNeedsBounds): number {
  if (!Number.isFinite(value)) return (bounds.min + bounds.max) / 2
  return clampToBounds(value, bounds)
}

function clampBetween(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 对外快照一律冻结：需求写回权威状态后不应再被任何一处就地改动。 */
function createSnapshot(
  needs: LifeNeeds,
  resting: boolean,
  circadianFactor: number,
  simTimeMs: number,
  cumulativeSleepMs = 0,
  cumulativeAwakeMs = 0,
): LifeSnapshot {
  return Object.freeze({
    needs: Object.freeze({
      energy: needs.energy,
      curiosity: needs.curiosity,
      boredom: needs.boredom,
      socialNeed: needs.socialNeed,
    }),
    resting,
    circadianFactor,
    simTimeMs,
    cumulativeSleepMs,
    cumulativeAwakeMs,
  })
}

/**
 * 输入规范化：非法时间/小时/NaN 返回 null（调用方据此返回上次快照）。
 *
 * 为什么越界但有限的数值（例如坏快照里的 energy=150）不整步拒绝：这类值仍可被约束回合法区间，
 * 拒绝反而让需求永远停在坏掉的值上；真正不可恢复的只有 NaN 与非法时间语义。
 */
function normalizeStep(
  input: LifeStepInput,
  bounds: LifeNeedsBounds,
): {
  needs: LifeNeeds
  behavior: BehaviorState
  simTimeMs: number
  deltaMs: number
  hourOfDay: number
} | null {
  const { simTimeMs, deltaMs, hourOfDay } = input
  if (!Number.isFinite(simTimeMs) || simTimeMs < 0) return null
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return null
  // 小节约定：h 必须落在 [0,24) 内，否则说明上游时钟算错了；本模块不猜，交给上一份快照保持不变。
  if (!Number.isFinite(hourOfDay) || hourOfDay < 0 || hourOfDay >= HOURS_PER_DAY) return null
  const needs = input.needs
  if (!isFiniteNeeds(needs)) return null
  return {
    needs: {
      energy: clampToBounds(needs.energy, bounds),
      curiosity: clampToBounds(needs.curiosity, bounds),
      boredom: clampToBounds(needs.boredom, bounds),
      socialNeed: clampToBounds(needs.socialNeed, bounds),
    },
    behavior: input.behavior,
    simTimeMs,
    // 0–23 的小时可直接取整：节律表是逐小时的阶梯，8.9 时用 08:00 的倍率。
    hourOfDay: Math.floor(hourOfDay),
    deltaMs,
  }
}

function isFiniteNeeds(needs: LifeNeeds): boolean {
  return (
    Number.isFinite(needs.energy) &&
    Number.isFinite(needs.curiosity) &&
    Number.isFinite(needs.boredom) &&
    Number.isFinite(needs.socialNeed)
  )
}

// ---------------------------------------------------------------- 配置解析

/**
 * 由部分配置得到完整配置。
 *
 * 显式传错的值（NaN、非正 maxStepDelta、长度不对的节律表）直接抛错：这类错误是接线错误，
 * 若静默退回默认值，线上会表现为"参数改了但没生效"，比启动失败难查得多。
 */
function resolveConfig(partial: Partial<LifeEngineConfig> | undefined): LifeEngineConfig {
  if (partial === undefined) return DEFAULT_LIFE_CONFIG
  return freezeConfig({
    rates: resolveRates(partial.rates, DEFAULT_LIFE_CONFIG.rates, 'rates'),
    sleepRates: resolveRates(partial.sleepRates, DEFAULT_LIFE_CONFIG.sleepRates, 'sleepRates'),
    circadian: resolveCircadian(partial.circadian),
    maxStepDelta: requirePositive(partial.maxStepDelta, DEFAULT_LIFE_CONFIG.maxStepDelta, 'maxStepDelta'),
    bounds: resolveBounds(partial.bounds),
    sleepEnergyThreshold: requireFinite(
      partial.sleepEnergyThreshold,
      DEFAULT_LIFE_CONFIG.sleepEnergyThreshold,
      'sleepEnergyThreshold',
    ),
    activityDeltas: resolveActivityDeltas(partial.activityDeltas),
  })
}

/**
 * 活动增量表的兜底：缺项按默认表补，逐项校验为有限数。
 * 允许只覆盖某几个行为（例如只想调 play），其余沿用默认，避免调用方必须写全七项。
 */
function resolveActivityDeltas(
  source: Readonly<Record<BehaviorState, Readonly<Partial<LifeNeeds>>>> | undefined,
): Readonly<Record<BehaviorState, Readonly<Partial<LifeNeeds>>>> {
  if (source === undefined) return DEFAULT_LIFE_CONFIG.activityDeltas
  const resolved: Partial<Record<BehaviorState, Readonly<Partial<LifeNeeds>>>> = {}
  for (const [behavior, delta] of Object.entries(source)) {
    const fallback = DEFAULT_LIFE_CONFIG.activityDeltas[behavior as BehaviorState]
    const next: Partial<Record<keyof LifeNeeds, number>> = {}
    for (const key of NEED_KEYS) {
      next[key] = requireFinite(delta[key], fallback[key] ?? 0, `activityDeltas.${behavior}.${key}`)
    }
    resolved[behavior as BehaviorState] = next as Readonly<Partial<LifeNeeds>>
  }
  return { ...DEFAULT_LIFE_CONFIG.activityDeltas, ...resolved }
}

function resolveRates(
  source: LifeRateTable | undefined,
  fallback: LifeRateTable,
  field: string,
): LifeRateTable {
  if (source === undefined) return fallback
  return {
    energy: requireFinite(source.energy, fallback.energy, `${field}.energy`),
    curiosity: requireFinite(source.curiosity, fallback.curiosity, `${field}.curiosity`),
    boredom: requireFinite(source.boredom, fallback.boredom, `${field}.boredom`),
    socialNeed: requireFinite(source.socialNeed, fallback.socialNeed, `${field}.socialNeed`),
  }
}

function resolveCircadian(source: readonly number[] | undefined): readonly number[] {
  if (source === undefined) return DEFAULT_CIRCADIAN
  if (source.length !== HOURS_PER_DAY) {
    throw new RangeError(
      `[life-engine] circadian 必须是 ${HOURS_PER_DAY} 个元素（index = 本地小时），收到 ${String(source.length)} 个`,
    )
  }
  const table: number[] = []
  for (let hour = 0; hour < HOURS_PER_DAY; hour += 1) {
    const factor = source[hour]
    if (!Number.isFinite(factor) || factor <= 0) {
      throw new RangeError(
        `[life-engine] circadian[${hour}] 必须是正有限数（负倍率会把方向算反），收到 ${String(factor)}`,
      )
    }
    table.push(factor)
  }
  return Object.freeze(table)
}

function resolveBounds(source: LifeNeedsBounds | undefined): LifeNeedsBounds {
  if (source === undefined) return DEFAULT_LIFE_CONFIG.bounds
  const min = requireFinite(source.min, DEFAULT_LIFE_CONFIG.bounds.min, 'bounds.min')
  const max = requireFinite(source.max, DEFAULT_LIFE_CONFIG.bounds.max, 'bounds.max')
  if (max <= min) {
    throw new RangeError(`[life-engine] bounds 必须满足 min < max，收到 ${String(min)}–${String(max)}`)
  }
  return { min, max }
}

function requireFinite(value: number | undefined, fallback: number, field: string): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) {
    throw new RangeError(`[life-engine] ${field} 必须是有限数，收到 ${String(value)}`)
  }
  return value
}

function requirePositive(value: number | undefined, fallback: number, field: string): number {
  const resolved = requireFinite(value, fallback, field)
  if (resolved <= 0) {
    throw new RangeError(`[life-engine] ${field} 必须是正数，收到 ${String(resolved)}`)
  }
  return resolved
}

function freezeConfig(config: LifeEngineConfig): LifeEngineConfig {
  Object.freeze(config.rates)
  Object.freeze(config.sleepRates)
  Object.freeze(config.circadian)
  Object.freeze(config.bounds)
  return Object.freeze(config)
}

/** 个体差异倍率：一次取样落在 [0.95, 1.05]；坏 rng 输出按中性 1.0 处理。 */
function temperamentFrom(rng: Rng): number {
  const raw = rng()
  const unit = Number.isFinite(raw) ? clampBetween(raw, 0, 1) : 0.5
  return 0.95 + 0.1 * unit
}
