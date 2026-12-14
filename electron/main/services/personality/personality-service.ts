// PersonalityService：人格守卫与演化预留接口（SPEC 11.2 / v1_1.md Phase 4）。
//
// 核心约束：
//   1. coreIdentity（name / identity / speakingStyle）在 V1 永久固定，任何 LLM、事件或演化策略
//      试图修改都会被直接拒绝并抛出 PersonalityImmutableError；
//   2. traits（playfulness / affection / independence / nightOwl）取值 0–1，V1 默认关闭自动演化
//      （autoEvolve=false），仅预留 IPersonalityEvolution 接口与有界信号缓存，未来升级不需改写 BehaviorEngine。

import type {
  PersonalityCoreIdentity,
  PersonalityProfile,
  PersonalityTraits,
} from '../../../../src/shared/contracts.js'
import { DEFAULT_PERSONALITY } from '../../state/state-manager.js'

export class PersonalityImmutableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PersonalityImmutableError'
  }
}

export type PersonalitySignalKind =
  | 'positive-interaction'
  | 'rough-interaction'
  | 'night-activity'
  | 'solo-play'
  | 'chat'

export type PersonalityEvolutionSignal = Readonly<{
  kind: PersonalitySignalKind
  /** 信号强度 0–1（有界，无外部原始文本）。 */
  weight: number
  simTimeMs: number
}>

/** 未来 V2 人格演化策略的可替换接口：只允许提议 traits 增量，绝不触碰 coreIdentity。 */
export interface IPersonalityEvolution {
  readonly id: string
  propose(
    current: Readonly<PersonalityTraits>,
    signals: readonly PersonalityEvolutionSignal[],
  ): Readonly<Partial<PersonalityTraits>>
}

/** V1 默认策略：严格 no-op，绝不自动修改 traits。 */
export const V1_NOOP_EVOLUTION: IPersonalityEvolution = Object.freeze({
  id: 'v1-noop',
  propose: () => Object.freeze({}),
})

export type PersonalityEvolutionResult = Readonly<{
  changed: boolean
  profile: PersonalityProfile
  reason: 'v1-evolution-disabled' | 'no-delta' | 'evolved'
  delta: Readonly<Partial<PersonalityTraits>>
}>

export type PersonalityServiceOptions = Readonly<{
  /** V1 固定默认 false；显式设为 true 仅用于验证未来演化接口的边界与不变量。 */
  autoEvolve?: boolean
  strategy?: IPersonalityEvolution
  maxTraitDeltaPerEval?: number
  maxBufferedSignals?: number
}>

const TRAIT_KEYS: readonly (keyof PersonalityTraits)[] = [
  'playfulness',
  'affection',
  'independence',
  'nightOwl',
] as const

const SIGNAL_KINDS: ReadonlySet<string> = new Set<PersonalitySignalKind>([
  'positive-interaction',
  'rough-interaction',
  'night-activity',
  'solo-play',
  'chat',
])

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function freezeProfile(profile: PersonalityProfile): PersonalityProfile {
  return Object.freeze({
    coreIdentity: Object.freeze({
      name: profile.coreIdentity.name,
      identity: profile.coreIdentity.identity,
      speakingStyle: profile.coreIdentity.speakingStyle,
    }),
    traits: Object.freeze({
      playfulness: profile.traits.playfulness,
      affection: profile.traits.affection,
      independence: profile.traits.independence,
      nightOwl: profile.traits.nightOwl,
    }),
  })
}

function validateProfile(profile: PersonalityProfile): void {
  const { coreIdentity, traits } = profile
  if (coreIdentity.name.trim().length === 0) {
    throw new RangeError('[personality] coreIdentity.name 必须是非空字符串')
  }
  if (coreIdentity.identity.trim().length === 0) {
    throw new RangeError('[personality] coreIdentity.identity 必须是非空字符串')
  }
  if (coreIdentity.speakingStyle.trim().length === 0) {
    throw new RangeError('[personality] coreIdentity.speakingStyle 必须是非空字符串')
  }
  for (const key of TRAIT_KEYS) {
    const value = traits[key]
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError(`[personality] traits.${key} 必须在 0–1 之间，收到 ${String(value)}`)
    }
  }
}

export class PersonalityService {
  private readonly fixedCoreIdentity: PersonalityCoreIdentity
  private currentProfile: PersonalityProfile
  private readonly autoEvolve: boolean
  private readonly strategy: IPersonalityEvolution
  private readonly maxTraitDelta: number
  private readonly maxBufferedSignals: number
  private signals: PersonalityEvolutionSignal[] = []

  constructor(
    initial: PersonalityProfile = DEFAULT_PERSONALITY,
    options: PersonalityServiceOptions = {},
  ) {
    validateProfile(initial)
    this.currentProfile = freezeProfile(initial)
    this.fixedCoreIdentity = this.currentProfile.coreIdentity
    this.autoEvolve = options.autoEvolve ?? false
    this.strategy = options.strategy ?? V1_NOOP_EVOLUTION
    const maxDelta = options.maxTraitDeltaPerEval ?? 0.02
    if (!Number.isFinite(maxDelta) || maxDelta <= 0 || maxDelta > 0.25) {
      throw new RangeError('[personality] maxTraitDeltaPerEval 必须在 (0, 0.25] 之间')
    }
    this.maxTraitDelta = maxDelta
    this.maxBufferedSignals = Math.max(8, Math.floor(options.maxBufferedSignals ?? 128))
  }

  get profile(): PersonalityProfile {
    return this.currentProfile
  }

  get coreIdentity(): PersonalityCoreIdentity {
    return this.fixedCoreIdentity
  }

  get traits(): PersonalityTraits {
    return this.currentProfile.traits
  }

  get bufferedSignalCount(): number {
    return this.signals.length
  }

  /** 校验任意候选 coreIdentity 未偏离初始固定身份；一旦偏离立刻抛 PersonalityImmutableError。 */
  assertCoreIdentityImmutable(candidate: Readonly<PersonalityCoreIdentity>): void {
    if (
      candidate.name !== this.fixedCoreIdentity.name ||
      candidate.identity !== this.fixedCoreIdentity.identity ||
      candidate.speakingStyle !== this.fixedCoreIdentity.speakingStyle
    ) {
      throw new PersonalityImmutableError('[personality] 禁止篡改固定 coreIdentity（SPEC 11.2）')
    }
  }

  /** 明确拦截来自 LLM 或外部自动逻辑对人格的改写请求。 */
  guardExternalUpdate(
    candidate: Readonly<PersonalityProfile>,
    source: 'llm' | 'auto' | 'user-config',
  ): PersonalityProfile {
    this.assertCoreIdentityImmutable(candidate.coreIdentity)
    if (source === 'llm' || source === 'auto') {
      throw new PersonalityImmutableError(
        `[personality] 拒绝来自 ${source} 的人格自动修改请求（V1 核心人格与特质不可被自动篡改）`,
      )
    }
    validateProfile(candidate)
    this.currentProfile = freezeProfile({
      coreIdentity: this.fixedCoreIdentity,
      traits: candidate.traits,
    })
    return this.currentProfile
  }

  /** 记录长期互动信号（只存脱敏摘要，有界队列，防止内存无界增长）。 */
  recordSignal(signal: PersonalityEvolutionSignal): boolean {
    if (!SIGNAL_KINDS.has(signal.kind)) return false
    if (!Number.isFinite(signal.simTimeMs) || signal.simTimeMs < 0) return false
    if (!Number.isFinite(signal.weight) || signal.weight <= 0) return false
    this.signals.push(
      Object.freeze({
        kind: signal.kind,
        weight: clamp01(signal.weight),
        simTimeMs: signal.simTimeMs,
      }),
    )
    if (this.signals.length > this.maxBufferedSignals) {
      this.signals.splice(0, this.signals.length - this.maxBufferedSignals)
    }
    return true
  }

  /**
   * 评估一次人格演化。
   * V1 默认 autoEvolve=false：直接返回原 profile，不改写任何 traits，更绝不触碰 coreIdentity。
   */
  evaluateEvolution(): PersonalityEvolutionResult {
    if (!this.autoEvolve) {
      return Object.freeze({
        changed: false,
        profile: this.currentProfile,
        reason: 'v1-evolution-disabled',
        delta: Object.freeze({}),
      })
    }
    const proposal = this.strategy.propose(this.currentProfile.traits, Object.freeze([...this.signals]))
    this.signals = []
    const nextTraits: Record<keyof PersonalityTraits, number> = { ...this.currentProfile.traits }
    const appliedDelta: Partial<Record<keyof PersonalityTraits, number>> = {}
    let changed = false
    for (const key of TRAIT_KEYS) {
      const raw = proposal[key]
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw === 0) continue
      const bounded = Math.max(-this.maxTraitDelta, Math.min(this.maxTraitDelta, raw))
      const updated = round4(clamp01(nextTraits[key] + bounded))
      if (updated !== nextTraits[key]) {
        appliedDelta[key] = round4(updated - nextTraits[key])
        nextTraits[key] = updated
        changed = true
      }
    }
    if (!changed) {
      return Object.freeze({
        changed: false,
        profile: this.currentProfile,
        reason: 'no-delta',
        delta: Object.freeze({}),
      })
    }
    this.currentProfile = freezeProfile({
      coreIdentity: this.fixedCoreIdentity,
      traits: nextTraits,
    })
    return Object.freeze({
      changed: true,
      profile: this.currentProfile,
      reason: 'evolved',
      delta: Object.freeze(appliedDelta),
    })
  }
}
