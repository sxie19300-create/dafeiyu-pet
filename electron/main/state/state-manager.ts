// Main 进程唯一权威的"生命状态"容器（SPECIFICATION 2.2 强制架构规则、7.3、11.2）。
//
// 为什么需要这一层：需求、情绪、行为、bond、人格此前散落在各引擎的私有字段里，快照与事件
// 排序无法回答"这条状态是第几版"。本模块把 V1 的生命状态收拢成一个不可变值对象，并提供单调
// 版本号（version）、代次（generation，Renderer 重载/崩溃后递增）和同步订阅，作为快照、日志
// 与持久化的唯一来源。窗口布局、安全门、角色几何属于运行时字段，仍由 app-main 组装进
// AppSnapshot，不进本模块（避免与集成侧抢同一份状态）。
//
// 不可变性策略：**深冻结（Object.freeze），而不是每次读都深拷贝**。
//   - state 是高频读（每帧快照、事件、决策）；深拷贝会给热路径带来无谓分配与 GC 抖动；
//   - 冻结后 getter 返回同一个引用，调用方还能用 === 判断"状态是否真的变了"；
//   - 代价只在写入路径（apply）上，而权威状态的写入频率是 1Hz~数 Hz 级别。
//   冻结覆盖已知嵌套对象（needs / personality / coreIdentity / traits），外部拿到的引用无法被
//   就地篡改；apply 合并时会**复制**嵌套对象，因此不会顺带冻结调用方传入的对象。
//
// 校验失败一律抛错，不做静默 clamp：权威状态被悄悄夹到边界会让"我到底写了什么"不可追溯，
// 而边界值本来就该由各引擎自己算准。

import type {
  BehaviorState,
  EmotionType,
  PersonalityProfile,
} from '../../../src/shared/contracts.js'

// ---------------------------------------------------------------- 公共类型

/** 四项核心需求（第 8.2 节），全部 0–100。 */
export type CoreNeeds = Readonly<{
  energy: number
  curiosity: number
  boredom: number
  socialNeed: number
}>

/**
 * 权威"生命状态"核心。
 *
 * 刻意只包含生命状态：窗口/安全/metrics 等运行时字段由 app-main 组装成 AppSnapshot，
 * 不在这里维护，避免两个模块同时写同一份快照。
 */
export type CoreState = Readonly<{
  behavior: BehaviorState
  emotion: EmotionType
  needs: CoreNeeds
  /** 亲密度 0–100（RelationshipEngine 是唯一所有者，这里只存权威值）。 */
  bond: number
  personality: PersonalityProfile
  /** 模拟时间（ms），由 SimulationClock 推进后写入。 */
  simulationTimeMs: number
  /** 本状态最后一次被写入时的真实时刻（ms）。 */
  updatedAt: number
}>

export type StateManagerOptions = Readonly<{
  /** 代次初值，默认 1；从持久化快照恢复时用于接续代次。 */
  initialGeneration?: number
  /** 墙钟来源，默认 Date.now；测试注入固定值即可断言 updatedAt。 */
  now?: () => number
}>

export type StateListener = (state: CoreState, version: number) => void

/** 权威状态写入被拒绝（校验不通过）。调用方据此区分"业务拒绝"与真正的编程错误。 */
export class StateValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StateValidationError'
  }
}

// ---------------------------------------------------------------- V1 默认值

/**
 * V1 固定人格（第 11.2 节：coreIdentity 不允许 LLM 修改，traits 不自动演化）。
 * 数值是 V1 的初始权重，BehaviorEngine 只许读取，不许回写。
 */
export const DEFAULT_PERSONALITY: PersonalityProfile = Object.freeze({
  coreIdentity: Object.freeze({
    name: '大肥鱼',
    identity: '一条住在屏幕里、有点黏人又爱发呆的小鱼',
    speakingStyle: '简短、生活化、偶尔撒娇，不说教',
  }),
  traits: Object.freeze({
    playfulness: 0.7,
    affection: 0.65,
    independence: 0.35,
    nightOwl: 0.3,
  }),
})

/** 全新的初始生命状态。bond 的初值由 RelationshipEngine 后续接管，这里只是 V1 占位。 */
export const DEFAULT_CORE_STATE: CoreState = Object.freeze({
  behavior: 'idle',
  emotion: 'neutral',
  needs: Object.freeze({ energy: 80, curiosity: 60, boredom: 20, socialNeed: 40 }),
  bond: 50,
  personality: DEFAULT_PERSONALITY,
  simulationTimeMs: 0,
  updatedAt: 0,
})

// ---------------------------------------------------------------- 枚举与字段表

// 用 Record<EmotionType, true> / Record<BehaviorState, true> 而不是数组，是为了让"漏一个成员"
// 变成编译错误：新增情绪类型却忘了加进校验表，会让合法值被权威状态拒绝（fail-closed 但难查）。
const EMOTION_TABLE = {
  happy: true,
  sad: true,
  angry: true,
  shy: true,
  sleepy: true,
  curious: true,
  excited: true,
  neutral: true,
} satisfies Record<EmotionType, true>

const BEHAVIOR_TABLE = {
  idle: true,
  wander: true,
  explore: true,
  play: true,
  rest: true,
  sleep: true,
  approach: true,
} satisfies Record<BehaviorState, true>

const EMOTION_SET: ReadonlySet<string> = new Set(Object.keys(EMOTION_TABLE))
const BEHAVIOR_SET: ReadonlySet<string> = new Set(Object.keys(BEHAVIOR_TABLE))

const CORE_KEYS = [
  'behavior',
  'emotion',
  'needs',
  'bond',
  'personality',
  'simulationTimeMs',
  'updatedAt',
] as const
const CORE_KEY_SET: ReadonlySet<string> = new Set(CORE_KEYS)

const NEED_KEYS = ['energy', 'curiosity', 'boredom', 'socialNeed'] as const
const NEED_KEY_SET: ReadonlySet<string> = new Set(NEED_KEYS)
const TRAIT_KEYS = ['playfulness', 'affection', 'independence', 'nightOwl'] as const
const TRAIT_KEY_SET: ReadonlySet<string> = new Set(TRAIT_KEYS)
const IDENTITY_KEYS = ['name', 'identity', 'speakingStyle'] as const
const IDENTITY_KEY_SET: ReadonlySet<string> = new Set(IDENTITY_KEYS)
const PROFILE_KEYS = ['coreIdentity', 'traits'] as const
const PROFILE_KEY_SET: ReadonlySet<string> = new Set(PROFILE_KEYS)

// ---------------------------------------------------------------- 校验

type Source = 'constructor' | 'apply' | 'set-simulation-time'

function fail(reason: string, source: Source, detail: string): never {
  throw new StateValidationError(
    `[state-manager] 拒绝写入（reason=${reason}，来源=${source}）：${detail}`,
  )
}

/** reason 只用于诊断日志，但必须是可读的非空字符串，否则日志里无法定位是谁写的。 */
function assertReason(reason: string): void {
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    throw new StateValidationError(
      `[state-manager] 拒绝写入：reason 必须是非空字符串，收到 ${JSON.stringify(reason)}`,
    )
  }
}

function assertPlainObject(
  value: unknown,
  field: string,
  reason: string,
  source: Source,
): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(reason, source, `${field} 必须是普通对象，收到 ${describe(value)}`)
  }
}

function assertKnownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  field: string,
  reason: string,
  source: Source,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail(reason, source, `${field} 含未知字段 ${key}（拼写错误会被拒绝，不做静默忽略）`)
    }
  }
}

/** 权威状态不做深合并：给 needs / traits 就必须给完整对象，否则"半个需求"会进入状态。 */
function assertRequiredKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  field: string,
  reason: string,
  source: Source,
): void {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      fail(reason, source, `${field} 缺少字段 ${key}（权威状态不做深合并，必须给完整对象）`)
    }
  }
}

function assertNumberInRange(
  field: string,
  value: number,
  min: number,
  max: number,
  reason: string,
  source: Source,
): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(reason, source, `${field} 必须是有限数，收到 ${describe(value)}`)
  }
  if (value < min || value > max) {
    fail(reason, source, `${field}=${String(value)} 越界（合法范围 ${min}–${max}，不做静默 clamp）`)
  }
}

function assertNonNegativeFinite(
  field: string,
  value: number,
  reason: string,
  source: Source,
): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(reason, source, `${field} 必须是有限非负数，收到 ${describe(value)}`)
  }
}

function assertText(field: string, value: string, reason: string, source: Source): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(reason, source, `${field} 必须是非空字符串，收到 ${describe(value)}`)
  }
}

function describe(value: unknown): string {
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === null) return 'null'
  return typeof value
}

/** 校验 patch 的形状：未知字段、嵌套对象结构、以及"必须完整"的嵌套字段。 */
function assertPatchShape(
  patch: Readonly<Partial<CoreState>>,
  reason: string,
  source: Source,
): void {
  if (typeof patch !== 'object' || patch === null) {
    fail(reason, source, `patch 必须是对象，收到 ${describe(patch)}`)
  }
  assertKnownKeys(patch as Record<string, unknown>, CORE_KEY_SET, 'patch', reason, source)

  const needs: unknown = patch.needs
  if (needs !== undefined) {
    assertPlainObject(needs, 'needs', reason, source)
    assertKnownKeys(needs, NEED_KEY_SET, 'needs', reason, source)
    assertRequiredKeys(needs, NEED_KEYS, 'needs', reason, source)
  }

  const personality: unknown = patch.personality
  if (personality !== undefined) {
    assertPlainObject(personality, 'personality', reason, source)
    assertKnownKeys(personality, PROFILE_KEY_SET, 'personality', reason, source)
    assertRequiredKeys(personality, PROFILE_KEYS, 'personality', reason, source)
    const coreIdentity: unknown = personality['coreIdentity']
    assertPlainObject(coreIdentity, 'personality.coreIdentity', reason, source)
    assertKnownKeys(coreIdentity, IDENTITY_KEY_SET, 'personality.coreIdentity', reason, source)
    assertRequiredKeys(coreIdentity, IDENTITY_KEYS, 'personality.coreIdentity', reason, source)
    const traits: unknown = personality['traits']
    assertPlainObject(traits, 'personality.traits', reason, source)
    assertKnownKeys(traits, TRAIT_KEY_SET, 'personality.traits', reason, source)
    assertRequiredKeys(traits, TRAIT_KEYS, 'personality.traits', reason, source)
  }
}

function assertCoreIdentityUnchanged(
  current: CoreState['personality']['coreIdentity'],
  candidate: CoreState['personality']['coreIdentity'],
  reason: string,
): void {
  if (
    candidate.name !== current.name ||
    candidate.identity !== current.identity ||
    candidate.speakingStyle !== current.speakingStyle
  ) {
    fail(reason, 'apply', 'personality.coreIdentity 在运行时固定不可篡改（SPEC 11.2）')
  }
}

/** 校验整份候选状态的取值范围。任何一项不通过，调用方都不会提交。 */
function assertCore(core: CoreState, reason: string, source: Source): void {
  if (typeof core.emotion !== 'string' || !EMOTION_SET.has(core.emotion)) {
    fail(reason, source, `emotion=${describe(core.emotion)} 不是合法的 EmotionType`)
  }
  if (typeof core.behavior !== 'string' || !BEHAVIOR_SET.has(core.behavior)) {
    fail(reason, source, `behavior=${describe(core.behavior)} 不是合法的 BehaviorState`)
  }
  assertNumberInRange('needs.energy', core.needs.energy, 0, 100, reason, source)
  assertNumberInRange('needs.curiosity', core.needs.curiosity, 0, 100, reason, source)
  assertNumberInRange('needs.boredom', core.needs.boredom, 0, 100, reason, source)
  assertNumberInRange('needs.socialNeed', core.needs.socialNeed, 0, 100, reason, source)
  assertNumberInRange('bond', core.bond, 0, 100, reason, source)
  assertNumberInRange('personality.traits.playfulness', core.personality.traits.playfulness, 0, 1, reason, source)
  assertNumberInRange('personality.traits.affection', core.personality.traits.affection, 0, 1, reason, source)
  assertNumberInRange('personality.traits.independence', core.personality.traits.independence, 0, 1, reason, source)
  assertNumberInRange('personality.traits.nightOwl', core.personality.traits.nightOwl, 0, 1, reason, source)
  assertText('personality.coreIdentity.name', core.personality.coreIdentity.name, reason, source)
  assertText('personality.coreIdentity.identity', core.personality.coreIdentity.identity, reason, source)
  assertText('personality.coreIdentity.speakingStyle', core.personality.coreIdentity.speakingStyle, reason, source)
  assertNonNegativeFinite('simulationTimeMs', core.simulationTimeMs, reason, source)
  assertNonNegativeFinite('updatedAt', core.updatedAt, reason, source)
}

// ---------------------------------------------------------------- 合并与冻结

/**
 * 由旧状态 + patch 组装候选状态（不写入、不冻结）。
 *
 * 嵌套对象一律复制：既能冻结副本而不冻结调用方的对象，也让"旧状态引用"在写入后仍然安全可读。
 */
function composeCore(
  base: CoreState,
  patch: Readonly<Partial<CoreState>>,
  updatedAtFallback: number,
): CoreState {
  const needs = patch.needs ?? base.needs
  const personality = patch.personality ?? base.personality
  return {
    behavior: patch.behavior ?? base.behavior,
    emotion: patch.emotion ?? base.emotion,
    needs: {
      energy: needs.energy,
      curiosity: needs.curiosity,
      boredom: needs.boredom,
      socialNeed: needs.socialNeed,
    },
    bond: patch.bond ?? base.bond,
    personality: {
      coreIdentity: {
        name: personality.coreIdentity.name,
        identity: personality.coreIdentity.identity,
        speakingStyle: personality.coreIdentity.speakingStyle,
      },
      traits: {
        playfulness: personality.traits.playfulness,
        affection: personality.traits.affection,
        independence: personality.traits.independence,
        nightOwl: personality.traits.nightOwl,
      },
    },
    simulationTimeMs: patch.simulationTimeMs ?? base.simulationTimeMs,
    // updatedAt 允许显式给（离线结算回填历史时刻），否则用注入墙钟。
    updatedAt: patch.updatedAt ?? updatedAtFallback,
  }
}

/** 深冻结已知嵌套对象；返回同一引用，避免 getter 路径上的拷贝。 */
function freezeCore(core: CoreState): CoreState {
  Object.freeze(core.personality.coreIdentity)
  Object.freeze(core.personality.traits)
  Object.freeze(core.personality)
  Object.freeze(core.needs)
  return Object.freeze(core)
}

// ---------------------------------------------------------------- StateManager

export class StateManager {
  private current: CoreState
  private revision = 1
  private generationValue: number
  private readonly clock: () => number
  private readonly listeners = new Set<StateListener>()

  constructor(initial: Readonly<Partial<CoreState>> = {}, options: StateManagerOptions = {}) {
    const initialGeneration = options.initialGeneration ?? 1
    if (!Number.isSafeInteger(initialGeneration) || initialGeneration < 1) {
      throw new RangeError(
        `[state-manager] initialGeneration 必须是 ≥1 的安全整数，收到 ${String(initialGeneration)}`,
      )
    }
    this.generationValue = initialGeneration
    this.clock = options.now ?? Date.now
    assertPatchShape(initial, 'constructor', 'constructor')
    const composed = composeCore(DEFAULT_CORE_STATE, initial, this.clock())
    assertCore(composed, 'constructor', 'constructor')
    this.current = freezeCore(composed)
  }

  /** 当前权威状态（深冻结；同一版本内引用稳定，可直接用 === 比较是否变化）。 */
  get state(): CoreState {
    return this.current
  }

  /** 状态版本号，构造即 1，此后每次 apply / bumpGeneration 递增 1，只增不减。 */
  get version(): number {
    return this.revision
  }

  /**
   * 代次：Renderer 重载/崩溃、布局代次等"世界换代"场景递增，与 version 分开。
   * 为什么分开：version 描述"状态数据变了几次"，generation 描述"这是第几代世界"；
   * 旧代事件必须按 generation 拒绝，而状态可能在同一代内被改过很多次。
   */
  get generation(): number {
    return this.generationValue
  }

  /**
   * 唯一写入口：校验通过才写入并同步通知订阅者，返回新版本号；任何一项校验失败抛错且
   * 不产生任何状态变化（原子）。
   *
   * 若订阅者抛出异常，本方法会在**状态已提交之后**抛出 AggregateError（消息里带 version）：
   * 状态已变、version 已递增，调用方不能用"抛错"推断"没写入"。
   *
   * @param patch 只给需要改的字段；嵌套对象（needs / personality）必须整体给。
   * @param reason 诊断用原因（如 'life-tick'、'user-poke'），会进入错误信息与日志。
   */
  apply(patch: Readonly<Partial<CoreState>>, reason: string): number {
    assertReason(reason)
    assertPatchShape(patch, reason, 'apply')
    const candidate = composeCore(this.current, patch, this.clock())
    assertCore(candidate, reason, 'apply')
    if (patch.personality !== undefined) {
      assertCoreIdentityUnchanged(
        this.current.personality.coreIdentity,
        candidate.personality.coreIdentity,
        reason,
      )
    }
    this.current = freezeCore(candidate)
    this.revision += 1
    const version = this.revision
    this.notify(version)
    return version
  }

  /**
   * 递增代次（Renderer 重载/崩溃后调用）。同时推进 version，保证版本号在任何写入后都单调。
   * 不触发订阅通知：状态内容没变，订阅者收到同一份状态只会白白重绘一次。
   */
  bumpGeneration(): number {
    this.generationValue += 1
    this.revision += 1
    return this.revision
  }

  /** 订阅状态变化；返回取消函数（可重复调用，取消后不再收到通知）。 */
  subscribe(listener: StateListener): () => void {
    if (typeof listener !== 'function') {
      throw new TypeError(`[state-manager] 订阅者必须是函数，收到 ${describe(listener)}`)
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 供离线有界结算 / 测试注入固定模拟时间（走 apply 的同一套校验与版本语义）。 */
  setSimulationTime(ms: number): void {
    this.apply({ simulationTimeMs: ms }, 'set-simulation-time')
  }

  /** 同步通知本轮订阅者；单个订阅者异常不阻断其余订阅者，最后聚合抛出。 */
  private notify(version: number): void {
    // 先复制：允许订阅者在通知过程中取消订阅而不破坏本轮遍历。
    const snapshot = [...this.listeners]
    const errors: unknown[] = []
    for (const listener of snapshot) {
      try {
        listener(this.current, version)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) {
      throw new AggregateError(
        errors,
        `[state-manager] 状态已提交（version=${version}），但有 1 个订阅者抛出异常`,
      )
    }
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        `[state-manager] 状态已提交（version=${version}），但有 ${errors.length} 个订阅者抛出异常`,
      )
    }
  }
}
