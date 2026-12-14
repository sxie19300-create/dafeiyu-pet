// 行为决策引擎（SPECIFICATION 第 9 章）：BehaviorState 的唯一状态机与唯一写入口。
//
// 为什么必须是纯逻辑模块：
//   - 强制架构规则（2.2）规定只有 BehaviorEngine 能改变当前 Activity，所以状态必须封在类内部，
//     外部只能经 update()/force() 触发，读取只能走 get state；
//   - 决策必须可确定性重放：模拟时间由 SimulationClock 以 simTimeMs 注入（本文件不读 Date.now），
//     随机只来自注入的 rng，因此"同输入 + 同种子"必然得到同一状态序列（可单测、可验收）；
//   - 本文件不 import electron、不写日志/文件，可被纯 Node 单元测试直接加载。
//
// 评分严格按 SPEC 9.3：
//   行为得分 = 基础权重 + 需求影响 + 情绪影响 + 时间影响 + 环境影响 + 人格特质影响 - 冷却惩罚
// 最短持续、冷却、重复惩罚、切换余量与滑动窗口限流共同保证"不得出现状态无限切换"（SPEC 9.4）。

import type {
  ActivityProfileMode,
  BehaviorState,
  CharacterAction,
  EmotionType,
  InteractionMode,
} from '../../../../src/shared/contracts.js'
import {
  BOND_BEHAVIOR_WEIGHTS,
  EMOTION_BEHAVIOR_WEIGHTS,
  PERSONALITY_BEHAVIOR_WEIGHTS,
  bondBehaviorDelta,
  emotionBehaviorDelta,
  personalityBehaviorDelta,
} from './behavior-weights.js'

export { BOND_BEHAVIOR_WEIGHTS, EMOTION_BEHAVIOR_WEIGHTS, PERSONALITY_BEHAVIOR_WEIGHTS }

// ---------------------------------------------------------------- 合法状态与动作映射

/**
 * BehaviorState 的完整闭集，顺序即评分并列时的稳定优先级（越靠前越保守）。
 *
 * 为什么单独维护一张表：BehaviorState 是"唯一行为状态机"的键空间，任何评分、限流、
 * 快照与合法性校验都必须遍历同一组值；talk / dragged / chat-input 属于 InteractionMode，
 * 不在本表内（SPEC 9.1）。
 */
export const BEHAVIOR_STATES = [
  'idle',
  'wander',
  'explore',
  'play',
  'rest',
  'sleep',
  'approach',
] as const satisfies readonly BehaviorState[]

/**
 * 运行时合法性判定。
 *
 * 为什么需要它：TypeScript 类型在运行时不存在，持久化快照、用户操作与安全门都可能在
 * 运行时传入字符串（例如 'talk'）。状态机必须自己拒绝，不能靠类型系统。
 */
export function isBehaviorState(value: unknown): value is BehaviorState {
  if (typeof value !== 'string') return false
  return (BEHAVIOR_STATES as readonly string[]).includes(value)
}

/** SPEC 9.1 的 BehaviorState → CharacterAction 默认映射；InteractionMode 的视觉覆盖不在此处。 */
const ACTION_BY_STATE: Readonly<Record<BehaviorState, CharacterAction>> = {
  idle: 'idle',
  wander: 'walk',
  explore: 'look',
  play: 'play',
  rest: 'stretch',
  sleep: 'sleep',
  approach: 'walk',
}

/** 行为状态对应的默认动作；Main 汇总表现时可直接消费。 */
export function behaviorAction(state: BehaviorState): CharacterAction {
  return ACTION_BY_STATE[state]
}

// ---------------------------------------------------------------- 决策输入 / 输出契约

export type BehaviorInputs = Readonly<{
  /** 模拟时间（ms），由外部 SimulationClock 驱动，引擎内部不读 Date.now */
  simTimeMs: number
  needs: Readonly<{ energy: number; curiosity: number; boredom: number; socialNeed: number }>
  emotion: EmotionType
  emotionIntensity: number // 0–1
  /** 亲密度 0–100（RelationshipEngine 唯一产出；省略按中性 50 处理，只调权重不切换状态）。 */
  bond?: number
  /** 当前互动模式；非 'none' 时用户操作优先，不得被自主行为抢占 */
  interactionMode: InteractionMode
  /** 当前小时（0–23），用于昼夜节律权重；由 ClockProvider 注入 */
  hourOfDay: number
  /** 用户是否刚回来（主动社交触发源） */
  userReturned: boolean
  /** 三档互动模式（SPEC 13.2，省略按 normal 处理）。 */
  activityMode?: ActivityProfileMode
  personality: Readonly<{
    playfulness: number
    affection: number
    independence: number
    nightOwl: number
  }>
}>

/**
 * 决策原因使用固定短语枚举：日志会原样写入脱敏日志，绝不允许拼接用户数据（需求 8）。
 *
 * - hold / user-interaction / min-duration / switch-margin / switch-rate-limit / cooldown / invalid-input
 *   是"没有切换"的固定原因；
 * - need-sleep / need-rest / need-play / need-explore / need-approach 表示由需求驱动的切换；
 * - switch-idle / switch-wander 表示非需求状态（发呆/闲逛）之间的自主切换。
 */
export type BehaviorReason =
  | 'hold'
  | 'user-interaction'
  | 'invalid-input'
  | 'min-duration'
  | 'switch-margin'
  | 'switch-rate-limit'
  | 'cooldown'
  | 'need-sleep'
  | 'need-rest'
  | 'need-play'
  | 'need-explore'
  | 'need-approach'
  | 'switch-idle'
  | 'switch-wander'

export type BehaviorDecision = Readonly<{
  /** 决策后的当前状态（可能不变） */
  state: BehaviorState
  changed: boolean
  /** 本次决策的候选评分（降序，便于日志与验收），只包含本轮合法候选 */
  scores: ReadonlyArray<Readonly<{ state: BehaviorState; score: number }>>
  /** BehaviorState 映射出的默认动作 */
  action: CharacterAction
  /** 决策原因（固定短语，便于脱敏日志） */
  reason: BehaviorReason
}>

// ---------------------------------------------------------------- 配置

export type BehaviorThresholds = Readonly<{
  /** 精力低于该值开始显著提升睡眠/休息权重（SPEC 9.3 示例）。 */
  lowEnergy: number
  /** 必要需求的硬例外阈值：精力不高于该值时允许绕过最短持续时间直接睡。 */
  criticalEnergy: number
  /** 好奇心高于该值显著提升 explore 权重（SPEC 9.3 示例）。 */
  highCuriosity: number
  /** 无聊高于该值显著提升 play 权重（SPEC 9.3 示例）。 */
  highBoredom: number
  /** 社交需求高于该值显著提升 approach 权重（SPEC 9.3 示例）。 */
  highSocialNeed: number
}>

export type BehaviorRepeatPenalty = Readonly<{
  /** 窗口内每多进入一次同一状态追加的扣分。 */
  perExtraRepeat: number
  /** 重复惩罚上限，保证必要需求（如 sleep）不会被扣到无法胜出。 */
  max: number
  /** 重复计数的滑动窗口（ms）。 */
  windowMs: number
}>

export type BehaviorEngineConfig = Readonly<{
  /** 每个状态的最短持续时间（ms）：未到时长不得自主离开（必要需求例外见 update）。 */
  minDurationMs: Readonly<Record<BehaviorState, number>>
  /** 状态冷却：离开后多久内再次进入会被扣分并硬性拦截自动切换。 */
  cooldowns: Readonly<Record<BehaviorState, number>>
  /** 冷却刚开始时的最大扣分（随剩余冷却线性衰减到 0）。 */
  cooldownPenalty: number
  repeatPenalty: BehaviorRepeatPenalty
  thresholds: BehaviorThresholds
  /** 候选必须比"维持当前状态"高出该分数才切换，防止高频抖动。 */
  switchMargin: number
  /** 滑动窗口（60s）内允许的自主切换次数上限，防止状态无限切换。 */
  maxSwitchesPerMinute: number
  /** 评分噪声幅度（±），用于打破并列、让行为自然，但不得高于 switchMargin。 */
  noiseAmplitude: number
}>

/**
 * 各状态最短持续时间（ms）与理由：
 *   - idle 2000：发呆是最便宜的默认态，稍等即可转向别的活动；
 *   - wander 4000：走到一半就改主意会让位移表现抖动；
 *   - explore 6000：探索是"前往不同位置"，过短会让角色原地来回看；
 *   - play 5000：玩耍动画（跳跃/转圈）需要一个完整表现周期；
 *   - rest 8000：休息是降低活动强度，过快切换等于没休息；
 *   - sleep 30000：睡眠必须稳定一段时间，否则精力恢复没有意义；
 *   - approach 4000：主动社交的接近过程需要时间，且不能一步三回头。
 */
export const DEFAULT_MIN_DURATION_MS: Readonly<Record<BehaviorState, number>> = {
  idle: 2_000,
  wander: 4_000,
  explore: 6_000,
  play: 5_000,
  rest: 8_000,
  sleep: 30_000,
  approach: 4_000,
}

/**
 * 各状态冷却时长（ms）与理由（离开后多久内再次进入会被扣分并拦截自动切换）：
 *   - idle 0：兜底状态，不需要冷却，否则"没有别的事可做"时会无状态可选；
 *   - wander 1500：闲逛刚结束可以很快再闲逛，但要避免与上一段无缝重复；
 *   - explore 4000 / play 3000：这两类活动最容易形成 A→B→A 振荡，冷却给足；
 *   - rest 6000：刚休息完不应马上又休息；
 *   - sleep 8000：睡醒后短时间内不应立刻再睡（必要需求例外可绕过）；
 *   - approach 2000：主动社交刚结束，短暂冷却即可。
 */
export const DEFAULT_COOLDOWNS: Readonly<Record<BehaviorState, number>> = {
  idle: 0,
  wander: 1_500,
  explore: 4_000,
  play: 3_000,
  rest: 6_000,
  sleep: 8_000,
  approach: 2_000,
}

export const DEFAULT_BEHAVIOR_THRESHOLDS: BehaviorThresholds = {
  lowEnergy: 20,
  criticalEnergy: 10,
  highCuriosity: 70,
  highBoredom: 70,
  highSocialNeed: 70,
}

export const DEFAULT_BEHAVIOR_ENGINE_CONFIG: BehaviorEngineConfig = {
  minDurationMs: DEFAULT_MIN_DURATION_MS,
  cooldowns: DEFAULT_COOLDOWNS,
  // 冷却刚开始扣 30 分：足以把"刚离开的状态"压到大多数候选之下，但不超过必要需求的量级。
  cooldownPenalty: 30,
  repeatPenalty: {
    perExtraRepeat: 8,
    max: 24,
    windowMs: 180_000,
  },
  thresholds: DEFAULT_BEHAVIOR_THRESHOLDS,
  // 6 分余量：严格大于最大双向噪声差（2 × 2.5 = 5），保证纯随机噪声绝不单独击穿切换闸门。
  switchMargin: 6,
  maxSwitchesPerMinute: 6,
  noiseAmplitude: 2.5,
}

/**
 * 桌面实机使用的舒缓生活节律配置：
 * - 拉长每个状态的最短持续与冷却时间，把每分钟自主切换上限压到 2 次；
 * - 提高 switchMargin（10 分），只有需求/情绪出现明显变化时才切换状态，彻底消除频繁换动作与满屏乱窜；
 * - 保留 DEFAULT_BEHAVIOR_ENGINE_CONFIG 不变，确保既有单元测试的时间基准完全兼容。
 */
export const CALM_RUNTIME_BEHAVIOR_CONFIG: BehaviorEngineConfig = {
  minDurationMs: {
    idle: 20_000,
    wander: 12_000,
    explore: 16_000,
    play: 12_000,
    rest: 25_000,
    sleep: 60_000,
    approach: 10_000,
  },
  cooldowns: {
    idle: 0,
    wander: 18_000,
    explore: 24_000,
    play: 28_000,
    rest: 30_000,
    sleep: 45_000,
    approach: 20_000,
  },
  cooldownPenalty: 34,
  repeatPenalty: {
    perExtraRepeat: 10,
    max: 30,
    windowMs: 300_000,
  },
  thresholds: DEFAULT_BEHAVIOR_THRESHOLDS,
  switchMargin: 10,
  maxSwitchesPerMinute: 2,
  noiseAmplitude: 2.5,
}

/** 基础权重：没有任何需求/情绪/时间/环境/人格影响时，各状态的相对倾向。 */
export const BEHAVIOR_BASE_WEIGHTS: Readonly<Record<BehaviorState, number>> = {
  idle: 24,
  wander: 18,
  explore: 16,
  play: 20,
  rest: 14,
  sleep: 18,
  approach: 12,
}

const ZERO_PENALTIES: BehaviorPenalties = { cooldown: 0, repeat: 0 }

// ---------------------------------------------------------------- 评分（SPEC 9.3，分项可测）

export type BehaviorScoreParts = Readonly<{
  state: BehaviorState
  base: number
  needs: number
  emotion: number
  time: number
  environment: number
  personality: number
  /** 亲密度影响（bond=50 时为 0）。 */
  bond: number
  /** 冷却 + 重复惩罚之和（公式中的"- 冷却惩罚"）。 */
  penalty: number
  noise: number
  total: number
}>

export type BehaviorPenalties = Readonly<{
  /** 冷却扣分（>= 0）。 */
  cooldown: number
  /** 重复进入惩罚（>= 0）。 */
  repeat: number
}>

/**
 * 计算单个状态的完整评分拆解，供引擎与测试共同使用。
 *
 * 拆成显式字段而不是只返回一个数：SPEC 9.3 要求公式每一项都成立且可验收，
 * 拆解让"是哪一项把状态推上去的"可以在单元测试里逐项断言。
 */
export function scoreBehaviorState(
  state: BehaviorState,
  inputs: BehaviorInputs,
  thresholds: BehaviorThresholds = DEFAULT_BEHAVIOR_THRESHOLDS,
  penalties: BehaviorPenalties = ZERO_PENALTIES,
  noise = 0,
): BehaviorScoreParts {
  const base = BEHAVIOR_BASE_WEIGHTS[state]
  const needs = needsInfluence(state, inputs.needs, thresholds)
  const emotion = emotionInfluence(state, inputs.emotion, inputs.emotionIntensity)
  const time = timeInfluence(state, inputs.hourOfDay)
  const environment = environmentInfluence(state, inputs.userReturned, inputs.activityMode)
  const personality = personalityBehaviorDelta(state, inputs.personality, isNightHour(inputs.hourOfDay))
  const bond = bondBehaviorDelta(state, inputs.bond ?? 50)
  const penalty = Math.max(0, penalties.cooldown) + Math.max(0, penalties.repeat)
  return {
    state,
    base,
    needs,
    emotion,
    time,
    environment,
    personality,
    bond,
    penalty,
    noise,
    total: base + needs + emotion + time + environment + personality + bond - penalty + noise,
  }
}

/** 需求影响：精力低 → 睡/休息；精力足 → 玩/逛；好奇 → 探索；无聊 → 玩/逛；社交 → 接近。 */
function needsInfluence(
  state: BehaviorState,
  needs: BehaviorInputs['needs'],
  thresholds: BehaviorThresholds,
): number {
  const energy = needs.energy
  const curiosity = needs.curiosity
  const boredom = needs.boredom
  const social = needs.socialNeed
  switch (state) {
    case 'idle':
      // 无聊时发呆是反需求的：高无聊显著压低 idle。
      return -Math.max(0, boredom - thresholds.highBoredom) * 0.8
    case 'wander':
      return Math.max(0, energy - 40) * 0.2 + boredom * 0.15
    case 'explore':
      // SPEC 9.3：curiosity > 70 提升 explore 权重；中高好奇心也给予温和推进，避免单一活动霸屏。
      return (
        Math.max(0, curiosity - thresholds.highCuriosity) * 1.5 +
        Math.max(0, curiosity - 45) * 0.35 +
        curiosity * 0.1
      )
    case 'play': {
      // 精力充足才玩；SPEC 9.3：boredom > 70 提升 play 权重；无聊已被满足（< 25）时产生饱足衰减。
      const satiety = Math.max(0, 25 - boredom) * 0.5
      return (
        Math.max(0, energy - 60) * 0.4 +
        Math.max(0, boredom - thresholds.highBoredom) * 1.2 -
        satiety
      )
    }
    case 'rest':
      return Math.max(0, 45 - energy) * 0.6
    case 'sleep':
      // SPEC 9.3：energy < 20 提升 sleep 权重；精力充足时反向压低。
      return Math.max(0, thresholds.lowEnergy - energy) * 4 - Math.max(0, energy - 60) * 0.3
    case 'approach':
      // SPEC 9.3：socialNeed > 70 提升 approach 权重。
      return Math.max(0, social - thresholds.highSocialNeed) * 1.5 + social * 0.1
    default:
      return 0
  }
}

/** 情绪影响（SPEC 11.1）：委托显式映射表，情绪只改权重，绝不直接决定行为。 */
function emotionInfluence(state: BehaviorState, emotion: EmotionType, intensity: number): number {
  return emotionBehaviorDelta(state, emotion, intensity)
}

/** 时间影响（SPEC 8.4 昼夜节律，只调权重不排时间表）。 */
function timeInfluence(state: BehaviorState, hourOfDay: number): number {
  if (inHourRange(hourOfDay, 2, 6)) {
    // 02–06：睡眠倾向最重，玩耍/闲逛被压低。
    if (state === 'sleep') return 25
    if (state === 'rest') return 10
    if (state === 'play') return -10
    if (state === 'wander') return -8
    return 0
  }
  if (inHourRange(hourOfDay, 6, 9)) {
    // 06–09：起床与活动。
    if (state === 'wander') return 8
    if (state === 'play') return 6
    if (state === 'sleep') return -12
    if (state === 'rest') return -6
    return 0
  }
  if (inHourRange(hourOfDay, 9, 12)) {
    // 09–12：探索、观察。
    if (state === 'explore') return 10
    if (state === 'wander') return 4
    return 0
  }
  if (inHourRange(hourOfDay, 12, 14)) {
    // 12–14：午间休息。
    if (state === 'rest') return 12
    if (state === 'sleep') return 6
    if (state === 'play') return -6
    return 0
  }
  if (inHourRange(hourOfDay, 14, 18)) {
    // 14–18：玩耍、探索。
    if (state === 'play') return 10
    if (state === 'explore') return 6
    return 0
  }
  if (inHourRange(hourOfDay, 18, 22)) {
    // 18–22：活动与社交。
    if (state === 'approach') return 10
    if (state === 'play') return 6
    if (state === 'wander') return 4
    return 0
  }
  // 22–02：活动减少。
  if (state === 'sleep') return 12
  if (state === 'rest') return 8
  if (state === 'play') return -8
  if (state === 'approach') return -4
  return 0
}

/** 环境影响：用户刚回来与三档互动模式（SPEC 13.1 / 13.2）。 */
function environmentInfluence(
  state: BehaviorState,
  userReturned: boolean,
  activityMode: ActivityProfileMode = 'normal',
): number {
  let value = 0
  if (userReturned) {
    if (state === 'approach') value += 35
    else if (state === 'play') value += 8
    else if (state === 'idle') value -= 5
  }
  if (activityMode === 'quiet') {
    if (state === 'approach') value -= 10
    if (state === 'idle') value += 4
  } else if (activityMode === 'lively') {
    if (state === 'explore' || state === 'play' || state === 'approach') value += 6
  }
  return value
}

// ---------------------------------------------------------------- 快照（Phase 6 持久化用）

export type BehaviorEngineSnapshot = Readonly<{
  v: 1
  state: BehaviorState
  /** 进入当前状态的模拟时间，用于最短持续判定。 */
  stateSinceMs: number
  /** 最近一次 update/force 的模拟时间，用于时钟回拨检测。 */
  lastUpdateMs: number
  /** 每个状态最近一次"被离开"的模拟时间；null 表示本次运行从未离开过。 */
  leftAtMs: Readonly<Record<BehaviorState, number | null>>
  /** 每个状态在重复惩罚窗口内的进入时间戳。 */
  entryTimesMs: Readonly<Record<BehaviorState, readonly number[]>>
  /** 60s 限流窗口内的自主切换时间戳（force 不计入）。 */
  switchTimesMs: readonly number[]
}>

/** 用户操作/安全门强制切换的固定原因短语（传入任意字符串都会被脱敏成 user-forced）。 */
export type BehaviorForceReason =
  | 'user-poke'
  | 'user-drag'
  | 'safety'
  | 'interaction'
  | 'user-forced'

const FORCE_REASONS: readonly BehaviorForceReason[] = [
  'user-poke',
  'user-drag',
  'safety',
  'interaction',
  'user-forced',
]

/** 为什么只允许固定短语：force 的 reason 会被写进脱敏日志，不能携带任何外部文本。 */
function sanitizeForceReason(reason: string): BehaviorForceReason {
  const found = FORCE_REASONS.find((candidate) => candidate === reason)
  return found ?? 'user-forced'
}

// ---------------------------------------------------------------- 状态机

/**
 * 唯一行为状态机。状态只能由 update()（自主决策）与 force()（用户/安全门）改写。
 *
 * 非法值处理策略（明确选择）：
 *   - 运行时入口 force()：非法 BehaviorState 返回 false 且状态不变，不抛错。
 *     理由：force 会被用户输入/安全门调用，抛错会中断主循环，拒绝即安全。
 *   - 持久化入口 fromSnapshot()：非法 BehaviorState 直接抛错。
 *     理由：快照损坏是数据一致性事故，启动期 fail-fast 比带着坏状态运行更安全。
 */
export class BehaviorEngine {
  private readonly config: BehaviorEngineConfig
  private readonly rng: () => number
  private currentState: BehaviorState = 'idle'
  private stateSinceMs = 0
  private lastUpdateMs = 0
  private readonly leftAtMs: Record<BehaviorState, number | null>
  private readonly entryTimesMs: Record<BehaviorState, number[]>
  private switchTimesMs: number[]
  private lastForceReason: BehaviorForceReason = 'user-forced'
  private interrupted: { state: BehaviorState; atMs: number } | null = null

  constructor(config?: Partial<BehaviorEngineConfig>, rng?: () => number) {
    this.config = resolveConfig(config)
    this.rng = rng ?? Math.random
    this.leftAtMs = createLeftAtTable()
    this.entryTimesMs = createEntryTimesTable()
    this.switchTimesMs = []
  }

  get state(): BehaviorState {
    return this.currentState
  }

  /** 最近一次 force 的脱敏原因短语（只可能是 BehaviorForceReason）。 */
  get forceReason(): BehaviorForceReason {
    return this.lastForceReason
  }

  /** 每个模拟步调用一次；返回决策结果（状态可能不变）。 */
  update(inputs: BehaviorInputs): BehaviorDecision {
    const normalized = normalizeBehaviorInputs(inputs)
    if (normalized === null) {
      // simTimeMs 非法：不推进任何状态，返回固定原因，避免把 NaN 写进快照。
      return this.holdDecision('invalid-input', [])
    }
    const now = normalized.simTimeMs
    this.handleClockRegression(now)
    this.lastUpdateMs = now

    // 用户操作优先（SPEC 9.5 最高优先级）：互动期间不评分、不切换，也不消费随机数。
    if (normalized.interactionMode !== 'none') {
      return this.holdDecision('user-interaction', [])
    }

    const scored = BEHAVIOR_STATES.map((state) => {
      const penalties: BehaviorPenalties = {
        cooldown: this.cooldownPenaltyFor(state, now),
        repeat: this.repeatPenaltyFor(state, now),
      }
      return scoreBehaviorState(
        state,
        normalized,
        this.config.thresholds,
        penalties,
        this.sampleNoise(),
      )
    })

    const ranked = [...scored].sort((left, right) => {
      if (right.total !== left.total) return right.total - left.total
      // 并列时按 BEHAVIOR_STATES 顺序，保证确定性。
      return BEHAVIOR_STATES.indexOf(left.state) - BEHAVIOR_STATES.indexOf(right.state)
    })
    const scores = ranked.map((part) => ({ state: part.state, score: part.total }))
    const best = ranked[0]
    if (best === undefined) return this.holdDecision('hold', scores)
    if (best.state === this.currentState) return this.holdDecision('hold', scores)

    const currentIndex = BEHAVIOR_STATES.indexOf(this.currentState)
    const currentScore = scored[currentIndex]
    if (currentScore === undefined) return this.holdDecision('hold', scores)

    // 必要需求的硬例外（SPEC 9.5 第 3 优先级）：精力极低时允许绕过最短持续与切换余量。
    // 但"滑动窗口限流"是防无限切换的最后一道保险，任何路径都不得绕过。
    const criticalSleep =
      best.state === 'sleep' && normalized.needs.energy <= this.config.thresholds.criticalEnergy
    if (criticalSleep) {
      if (this.recentSwitchCount(now) >= this.config.maxSwitchesPerMinute) {
        return this.holdDecision('switch-rate-limit', scores)
      }
      this.enter(best.state, now, true)
      return this.switchDecision(scores, best.state)
    }

    if (now - this.stateSinceMs < this.config.minDurationMs[this.currentState]) {
      return this.holdDecision('min-duration', scores)
    }
    if (this.recentSwitchCount(now) >= this.config.maxSwitchesPerMinute) {
      return this.holdDecision('switch-rate-limit', scores)
    }

    // 冷却命中最高分时不直接放弃，顺位回退考察次优候选（避免行为分布整体偏向 idle）。
    let blockedByCooldown = false
    for (const candidate of ranked) {
      if (candidate.state === this.currentState) break
      if (this.cooldownRemainingMs(candidate.state, now) > 0) {
        blockedByCooldown = true
        continue
      }
      if (candidate.total <= currentScore.total + this.config.switchMargin) {
        return this.holdDecision(blockedByCooldown ? 'cooldown' : 'switch-margin', scores)
      }
      this.enter(candidate.state, now, true)
      return this.switchDecision(scores, candidate.state)
    }
    return this.holdDecision(blockedByCooldown ? 'cooldown' : 'switch-margin', scores)
  }

  /**
   * 强制进入某状态（仅允许用户操作/安全门使用，且必须走合法性校验）。
   *
   * 用户直接操作优先级最高（SPEC 9.5），因此 force 不受最短持续、切换余量、冷却与限流约束；
   * 它也不计入自主切换的滑动窗口——限流保护的是"引擎自己抖"，不是用户操作。
   */
  force(state: BehaviorState, simTimeMs: number, reason: string): boolean {
    // 运行时入口的非法值策略：返回 false 而不是抛错（见类注释）。
    if (!isBehaviorState(state)) return false
    if (!Number.isFinite(simTimeMs) || simTimeMs < 0) return false
    this.lastForceReason = sanitizeForceReason(reason)
    this.handleClockRegression(simTimeMs)
    this.lastUpdateMs = Math.max(this.lastUpdateMs, simTimeMs)
    if (state === this.currentState) {
      // 用户重申当前状态：重置持续时间并记一次进入，但不产生切换。
      this.stateSinceMs = simTimeMs
      this.recordEntry(state, simTimeMs)
      return true
    }
    this.enter(state, simTimeMs, false)
    return true
  }

  /**
   * 临时打断当前活动并记录可恢复栈（SPEC 9.4：状态中断/恢复语义）。
   * 仅保留最外层被中断状态，避免连续互动覆盖原始活动目标。
   */
  interrupt(state: BehaviorState, simTimeMs: number, reason: string): boolean {
    if (!isBehaviorState(state) || !Number.isFinite(simTimeMs) || simTimeMs < 0) return false
    if (this.interrupted === null && state !== this.currentState) {
      this.interrupted = { state: this.currentState, atMs: simTimeMs }
    }
    return this.force(state, simTimeMs, reason)
  }

  /** 若存在未过期的被中断状态则恢复之，否则返回 false。 */
  resumeInterrupted(simTimeMs: number, maxAgeMs = 120_000): boolean {
    const saved = this.interrupted
    this.interrupted = null
    if (saved === null || !Number.isFinite(simTimeMs) || simTimeMs < 0) return false
    if (simTimeMs - saved.atMs > maxAgeMs || simTimeMs < saved.atMs) return false
    if (saved.state === this.currentState) return true
    return this.force(saved.state, simTimeMs, 'interaction')
  }

  get interruptedState(): BehaviorState | null {
    return this.interrupted?.state ?? null
  }

  /** 序列化为可持久化数据（Phase 6 用）。 */
  toSnapshot(): BehaviorEngineSnapshot {
    const entryTimesMs = {} as Record<BehaviorState, readonly number[]>
    for (const state of BEHAVIOR_STATES) {
      entryTimesMs[state] = [...this.entryTimesMs[state]]
    }
    return {
      v: 1,
      state: this.currentState,
      stateSinceMs: this.stateSinceMs,
      lastUpdateMs: this.lastUpdateMs,
      leftAtMs: { ...this.leftAtMs },
      entryTimesMs,
      switchTimesMs: [...this.switchTimesMs],
    }
  }

  /**
   * 从快照恢复。非法状态直接抛错（持久化入口的 fail-fast 策略，见类注释）。
   * 时间戳字段做容错清洗：单个坏数字退化为 0/null，避免一处损坏让整只宠物无法启动。
   */
  static fromSnapshot(
    data: BehaviorEngineSnapshot,
    config?: Partial<BehaviorEngineConfig>,
    rng?: () => number,
  ): BehaviorEngine {
    if (data.v !== 1 || !isBehaviorState(data.state)) {
      throw new Error('behavior-snapshot-invalid-state')
    }
    const engine = new BehaviorEngine(config, rng)
    engine.currentState = data.state
    engine.stateSinceMs = finiteOr(data.stateSinceMs, 0)
    engine.lastUpdateMs = finiteOr(data.lastUpdateMs, engine.stateSinceMs)
    for (const state of BEHAVIOR_STATES) {
      const left = data.leftAtMs[state]
      engine.leftAtMs[state] = typeof left === 'number' && Number.isFinite(left) ? left : null
      const list = engine.entryTimesMs[state]
      list.length = 0
      const entries = data.entryTimesMs[state]
      if (Array.isArray(entries)) {
        for (const time of entries) {
          if (typeof time === 'number' && Number.isFinite(time)) list.push(time)
        }
      }
    }
    engine.switchTimesMs = Array.isArray(data.switchTimesMs)
      ? data.switchTimesMs.filter((time) => Number.isFinite(time))
      : []
    return engine
  }

  // -------------------------------------------------------------- 内部：切换与时间窗口

  private enter(state: BehaviorState, now: number, countTowardsLimit: boolean): void {
    // 记录"离开旧状态"的时间，冷却从这里起算。
    if (state !== this.currentState) this.leftAtMs[this.currentState] = now
    this.currentState = state
    this.stateSinceMs = now
    this.recordEntry(state, now)
    if (countTowardsLimit) {
      this.switchTimesMs.push(now)
      this.trimSwitchTimes(now)
    }
  }

  private recordEntry(state: BehaviorState, now: number): void {
    const list = this.entryTimesMs[state]
    list.push(now)
    // 只保留窗口内的进入记录，避免长期运行时数组无界增长。
    const windowMs = this.config.repeatPenalty.windowMs
    while (list.length > 0) {
      const oldest = list[0]
      if (oldest === undefined) break
      if (now - oldest < windowMs) break
      list.shift()
    }
  }

  private trimSwitchTimes(now: number): void {
    while (this.switchTimesMs.length > 0) {
      const oldest = this.switchTimesMs[0]
      if (oldest === undefined) break
      if (now - oldest < 60_000) break
      this.switchTimesMs.shift()
    }
  }

  private recentSwitchCount(now: number): number {
    let count = 0
    for (const time of this.switchTimesMs) {
      const age = now - time
      if (age >= 0 && age < 60_000) count += 1
    }
    return count
  }

  /**
   * 模拟时钟回拨（快照恢复或外部时钟异常）时按"刚重启"处理：
   * 丢弃旧限流窗口，否则未来时间戳会让引擎永久卡在 switch-rate-limit。
   */
  private handleClockRegression(now: number): void {
    if (now >= this.lastUpdateMs) return
    this.switchTimesMs = []
    this.stateSinceMs = now
  }

  // -------------------------------------------------------------- 内部：惩罚计算

  /** 冷却扣分：剩余冷却越多扣得越狠，冷却期满归零。 */
  private cooldownPenaltyFor(state: BehaviorState, now: number): number {
    const cooldown = this.config.cooldowns[state]
    if (cooldown <= 0) return 0
    const remaining = this.cooldownRemainingMs(state, now)
    if (remaining <= 0) return 0
    return this.config.cooldownPenalty * (remaining / cooldown)
  }

  private cooldownRemainingMs(state: BehaviorState, now: number): number {
    const cooldown = this.config.cooldowns[state]
    if (cooldown <= 0) return 0
    const left = this.leftAtMs[state]
    if (left === null) return 0
    const elapsed = now - left
    if (elapsed < 0) return 0
    return Math.max(0, cooldown - elapsed)
  }

  /** 重复惩罚：同一状态在窗口内每多进入一次就追加固定扣分（上限 max）。 */
  private repeatPenaltyFor(state: BehaviorState, now: number): number {
    const { windowMs, perExtraRepeat, max } = this.config.repeatPenalty
    let count = 0
    for (const time of this.entryTimesMs[state]) {
      const age = now - time
      if (age >= 0 && age < windowMs) count += 1
    }
    const extra = Math.max(0, count - 1)
    return Math.min(max, extra * perExtraRepeat)
  }

  // -------------------------------------------------------------- 内部：决策结果

  private holdDecision(
    reason: BehaviorReason,
    scores: ReadonlyArray<Readonly<{ state: BehaviorState; score: number }>>,
  ): BehaviorDecision {
    return {
      state: this.currentState,
      changed: false,
      scores,
      action: behaviorAction(this.currentState),
      reason,
    }
  }

  private switchDecision(
    scores: ReadonlyArray<Readonly<{ state: BehaviorState; score: number }>>,
    state: BehaviorState,
  ): BehaviorDecision {
    return {
      state: this.currentState,
      changed: true,
      scores,
      action: behaviorAction(this.currentState),
      reason: switchReasonFor(state),
    }
  }

  /** 评分噪声只从注入的 rng 取样，保证同种子同序列（需求 7）。 */
  private sampleNoise(): number {
    const raw = this.rng()
    const unit = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5
    return (unit - 0.5) * 2 * this.config.noiseAmplitude
  }
}

// ---------------------------------------------------------------- 纯函数辅助

function switchReasonFor(state: BehaviorState): BehaviorReason {
  switch (state) {
    case 'sleep': return 'need-sleep'
    case 'rest': return 'need-rest'
    case 'play': return 'need-play'
    case 'explore': return 'need-explore'
    case 'approach': return 'need-approach'
    case 'idle': return 'switch-idle'
    case 'wander': return 'switch-wander'
    default: return 'hold'
  }
}

/** 昼夜节律区间判定；支持跨午夜区间（如 22–2）。 */
function inHourRange(hour: number, start: number, end: number): boolean {
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
}

function isNightHour(hour: number): boolean {
  return hour >= 22 || hour < 6
}

function createLeftAtTable(): Record<BehaviorState, number | null> {
  const table = {} as Record<BehaviorState, number | null>
  for (const state of BEHAVIOR_STATES) table[state] = null
  return table
}

function createEntryTimesTable(): Record<BehaviorState, number[]> {
  const table = {} as Record<BehaviorState, number[]>
  for (const state of BEHAVIOR_STATES) table[state] = []
  return table
}

/**
 * 输入规范化：需求/情绪强度/人格特质一律夹到合法取值范围，小时数取模到 0–23。
 * 为什么不在入口直接抛错：这些数值来自其他 Main 模块，单个越界值不应该让桌宠崩溃；
 * 真正不可恢复的只有非法状态（快照）与非法时间（拒绝推进）。
 */
function normalizeBehaviorInputs(inputs: BehaviorInputs): BehaviorInputs | null {
  if (!Number.isFinite(inputs.simTimeMs) || inputs.simTimeMs < 0) return null
  return {
    simTimeMs: inputs.simTimeMs,
    needs: {
      energy: clampNumber(inputs.needs.energy, 0, 100, 50),
      curiosity: clampNumber(inputs.needs.curiosity, 0, 100, 50),
      boredom: clampNumber(inputs.needs.boredom, 0, 100, 50),
      socialNeed: clampNumber(inputs.needs.socialNeed, 0, 100, 50),
    },
    emotion: inputs.emotion,
    emotionIntensity: clampNumber(inputs.emotionIntensity, 0, 1, 0),
    bond: clampNumber(inputs.bond ?? 50, 0, 100, 50),
    interactionMode: inputs.interactionMode,
    hourOfDay: normalizeHour(inputs.hourOfDay),
    userReturned: inputs.userReturned === true,
    activityMode: inputs.activityMode ?? 'normal',
    personality: {
      playfulness: clampNumber(inputs.personality.playfulness, 0, 1, 0.5),
      affection: clampNumber(inputs.personality.affection, 0, 1, 0.5),
      independence: clampNumber(inputs.personality.independence, 0, 1, 0.5),
      nightOwl: clampNumber(inputs.personality.nightOwl, 0, 1, 0.2),
    },
  }
}

function normalizeHour(hour: number): number {
  if (!Number.isFinite(hour)) return 12
  const wrapped = Math.floor(hour) % 24
  return wrapped < 0 ? wrapped + 24 : wrapped
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

/** 合并配置：嵌套的表逐键合并，标量做非负/区间清洗。 */
function resolveConfig(partial: Partial<BehaviorEngineConfig> | undefined): BehaviorEngineConfig {
  const base = DEFAULT_BEHAVIOR_ENGINE_CONFIG
  if (partial === undefined) return base
  const resolvedSwitchMargin = nonNegative(partial.switchMargin, base.switchMargin)
  const rawNoise = nonNegative(partial.noiseAmplitude, base.noiseAmplitude)
  // 硬约束：当 switchMargin > 0 时，单边噪声严格小于 switchMargin / 2，防止纯噪声击穿防抖闸门。
  const safeNoise =
    resolvedSwitchMargin > 0 ? Math.min(rawNoise, resolvedSwitchMargin * 0.45) : rawNoise
  return {
    minDurationMs: mergeNumberTable(base.minDurationMs, partial.minDurationMs),
    cooldowns: mergeNumberTable(base.cooldowns, partial.cooldowns),
    cooldownPenalty: nonNegative(partial.cooldownPenalty, base.cooldownPenalty),
    repeatPenalty: {
      perExtraRepeat: nonNegative(partial.repeatPenalty?.perExtraRepeat, base.repeatPenalty.perExtraRepeat),
      max: nonNegative(partial.repeatPenalty?.max, base.repeatPenalty.max),
      windowMs: Math.max(1, nonNegative(partial.repeatPenalty?.windowMs, base.repeatPenalty.windowMs)),
    },
    thresholds: {
      lowEnergy: clampNumber(partial.thresholds?.lowEnergy ?? base.thresholds.lowEnergy, 0, 100, base.thresholds.lowEnergy),
      criticalEnergy: clampNumber(partial.thresholds?.criticalEnergy ?? base.thresholds.criticalEnergy, 0, 100, base.thresholds.criticalEnergy),
      highCuriosity: clampNumber(partial.thresholds?.highCuriosity ?? base.thresholds.highCuriosity, 0, 100, base.thresholds.highCuriosity),
      highBoredom: clampNumber(partial.thresholds?.highBoredom ?? base.thresholds.highBoredom, 0, 100, base.thresholds.highBoredom),
      highSocialNeed: clampNumber(partial.thresholds?.highSocialNeed ?? base.thresholds.highSocialNeed, 0, 100, base.thresholds.highSocialNeed),
    },
    switchMargin: resolvedSwitchMargin,
    maxSwitchesPerMinute: Math.max(
      1,
      Math.floor(nonNegative(partial.maxSwitchesPerMinute, base.maxSwitchesPerMinute)),
    ),
    noiseAmplitude: safeNoise,
  }
}

function mergeNumberTable(
  base: Readonly<Record<BehaviorState, number>>,
  partial: Readonly<Record<BehaviorState, number>> | undefined,
): Readonly<Record<BehaviorState, number>> {
  const merged = {} as Record<BehaviorState, number>
  for (const state of BEHAVIOR_STATES) {
    merged[state] = nonNegative(partial?.[state], base[state])
  }
  return merged
}

function nonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, value)
}
