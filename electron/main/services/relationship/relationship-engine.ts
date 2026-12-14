// RelationshipEngine：亲密度 bond（0–100）的唯一所有者（SPEC 2.2-3 / 8.2）。
//
// 职责边界：
//   - LifeEngine 不维护 bond；BehaviorEngine 只读 bond 权重，绝不由本模块直接切换行为；
//   - 所有输入时间均为模拟时间 simTimeMs（不读 Date.now），保证事件流 100% 可重放；
//   - 防刷机制（单事件冷却 + 每模拟小时正向涨幅上限）与单步上限共同防止亲密度瞬间拉满或抖动；
//   - 长期无互动只在超过宽限期后极缓慢衰减到下限，绝不惩罚正常关机/离线（SPEC 7.3）。

import type { BondTier, PersonalityTraits } from '../../../../src/shared/contracts.js'

export type RelationshipEventKind =
  | 'poke-head'
  | 'poke-face'
  | 'poke-body'
  | 'poke-fin'
  | 'gentle-drag'
  | 'rough-drag'
  | 'chat-message'
  | 'user-return'
  | 'play-session'

export type RelationshipReason =
  | 'init'
  | 'hold'
  | 'cooldown'
  | 'hourly-cap'
  | 'invalid-input'
  | 'neglect-decay'
  | RelationshipEventKind

export type RelationshipEvent = Readonly<{
  kind: RelationshipEventKind
  simTimeMs: number
  /** 只读人格特质，用于调节亲密增减幅度；省略按中性 0.5 处理。 */
  traits?: Readonly<PersonalityTraits>
}>

export type RelationshipStepInput = Readonly<{
  simTimeMs: number
  deltaMs: number
  traits?: Readonly<PersonalityTraits>
}>

export type RelationshipSnapshot = Readonly<{
  bond: number
  tier: BondTier
  lastInteractionSimMs: number
  positiveGainThisHour: number
  reason: RelationshipReason
  simTimeMs: number
}>

export type RelationshipEngineConfig = Readonly<{
  initialBond: number
  minBond: number
  maxBond: number
  maxStepDelta: number
  maxPositiveGainPerHour: number
  neglectGraceMs: number
  neglectDecayPerHour: number
  neglectFloor: number
  eventDeltas: Readonly<Record<RelationshipEventKind, number>>
  eventCooldownMs: Readonly<Record<RelationshipEventKind, number>>
}>

export type RelationshipEngineSnapshot = Readonly<{
  v: 1
  bond: number
  lastInteractionSimMs: number
  lastSimTimeMs: number
  lastEventAtMs: Readonly<Partial<Record<RelationshipEventKind, number>>>
  positiveGains: ReadonlyArray<Readonly<{ atMs: number; amount: number }>>
}>

const MS_PER_HOUR = 3_600_000

const DEFAULT_EVENT_DELTAS: Readonly<Record<RelationshipEventKind, number>> = Object.freeze({
  'poke-head': 1.4,
  'poke-face': 0.9,
  'poke-body': 0.5,
  'poke-fin': 0.6,
  'gentle-drag': 0.4,
  'rough-drag': -1.8,
  'chat-message': 1.6,
  'user-return': 0.8,
  'play-session': 1.2,
})

const DEFAULT_EVENT_COOLDOWN_MS: Readonly<Record<RelationshipEventKind, number>> = Object.freeze({
  'poke-head': 6_000,
  'poke-face': 6_000,
  'poke-body': 8_000,
  'poke-fin': 8_000,
  'gentle-drag': 12_000,
  'rough-drag': 4_000,
  'chat-message': 10_000,
  'user-return': 300_000,
  'play-session': 60_000,
})

export const DEFAULT_RELATIONSHIP_CONFIG: RelationshipEngineConfig = Object.freeze({
  initialBond: 50,
  minBond: 0,
  maxBond: 100,
  maxStepDelta: 6,
  maxPositiveGainPerHour: 12,
  neglectGraceMs: 24 * MS_PER_HOUR,
  neglectDecayPerHour: 0.4,
  neglectFloor: 20,
  eventDeltas: DEFAULT_EVENT_DELTAS,
  eventCooldownMs: DEFAULT_EVENT_COOLDOWN_MS,
})

const EVENT_KINDS: ReadonlySet<string> = new Set(Object.keys(DEFAULT_EVENT_DELTAS))

/** 亲密度连续值（0–100）→ 语义分层。纯函数，便于行为权重与 UI 复用。 */
export function bondTierFor(bond: number): BondTier {
  if (!Number.isFinite(bond) || bond < 20) return 'stranger'
  if (bond < 40) return 'acquaintance'
  if (bond < 60) return 'friend'
  if (bond < 80) return 'close'
  return 'soulmate'
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

function roundBond(value: number): number {
  return Math.round(value * 1000) / 1000
}

function resolveConfig(partial?: Partial<RelationshipEngineConfig>): RelationshipEngineConfig {
  if (partial === undefined) return DEFAULT_RELATIONSHIP_CONFIG
  const minBond = partial.minBond ?? DEFAULT_RELATIONSHIP_CONFIG.minBond
  const maxBond = partial.maxBond ?? DEFAULT_RELATIONSHIP_CONFIG.maxBond
  if (!Number.isFinite(minBond) || !Number.isFinite(maxBond) || maxBond <= minBond) {
    throw new RangeError('[relationship-engine] bounds 非法')
  }
  const maxStepDelta = partial.maxStepDelta ?? DEFAULT_RELATIONSHIP_CONFIG.maxStepDelta
  const maxPositiveGainPerHour = partial.maxPositiveGainPerHour ?? DEFAULT_RELATIONSHIP_CONFIG.maxPositiveGainPerHour
  if (!Number.isFinite(maxStepDelta) || maxStepDelta <= 0) {
    throw new RangeError('[relationship-engine] maxStepDelta 必须是正数')
  }
  if (!Number.isFinite(maxPositiveGainPerHour) || maxPositiveGainPerHour <= 0) {
    throw new RangeError('[relationship-engine] maxPositiveGainPerHour 必须是正数')
  }
  return Object.freeze({
    initialBond: clamp(partial.initialBond ?? DEFAULT_RELATIONSHIP_CONFIG.initialBond, minBond, maxBond),
    minBond,
    maxBond,
    maxStepDelta,
    maxPositiveGainPerHour,
    neglectGraceMs: Math.max(0, partial.neglectGraceMs ?? DEFAULT_RELATIONSHIP_CONFIG.neglectGraceMs),
    neglectDecayPerHour: Math.max(0, partial.neglectDecayPerHour ?? DEFAULT_RELATIONSHIP_CONFIG.neglectDecayPerHour),
    neglectFloor: clamp(partial.neglectFloor ?? DEFAULT_RELATIONSHIP_CONFIG.neglectFloor, minBond, maxBond),
    eventDeltas: { ...DEFAULT_EVENT_DELTAS, ...partial.eventDeltas },
    eventCooldownMs: { ...DEFAULT_EVENT_COOLDOWN_MS, ...partial.eventCooldownMs },
  })
}

export class RelationshipEngine {
  private readonly cfg: RelationshipEngineConfig
  private currentBond: number
  private lastInteractionSimMs = 0
  private lastSimTimeMs = 0
  private readonly lastEventAtMs: Partial<Record<RelationshipEventKind, number>> = {}
  private positiveGains: Array<{ atMs: number; amount: number }> = []
  private lastSnapshot: RelationshipSnapshot

  constructor(config?: Partial<RelationshipEngineConfig>) {
    this.cfg = resolveConfig(config)
    this.currentBond = this.cfg.initialBond
    this.lastSnapshot = this.makeSnapshot('init', 0)
  }

  get bond(): number {
    return this.currentBond
  }

  get tier(): BondTier {
    return bondTierFor(this.currentBond)
  }

  get snapshot(): RelationshipSnapshot {
    return this.lastSnapshot
  }

  /** 处理一次离散互动事件；非法输入或冷却/每小时上限内返回稳定快照，绝不越界。 */
  applyEvent(event: RelationshipEvent): RelationshipSnapshot {
    if (!EVENT_KINDS.has(event.kind) || !Number.isFinite(event.simTimeMs) || event.simTimeMs < 0) {
      return this.makeSnapshot('invalid-input', this.lastSimTimeMs)
    }
    const now = event.simTimeMs
    this.handleClockRegression(now)
    this.lastSimTimeMs = now
    this.trimHourlyWindow(now)

    const prevAt = this.lastEventAtMs[event.kind]
    const cooldown = this.cfg.eventCooldownMs[event.kind]
    if (prevAt !== undefined && now - prevAt < cooldown) {
      this.lastInteractionSimMs = now
      this.lastSnapshot = this.makeSnapshot('cooldown', now)
      return this.lastSnapshot
    }

    const base = this.cfg.eventDeltas[event.kind]
    const affection = clamp(event.traits?.affection ?? 0.5, 0, 1)
    const independence = clamp(event.traits?.independence ?? 0.5, 0, 1)
    // 人格只调权重：高 affection 放大正向亲密，高 independence 缓和负向打击。
    let scaled = base >= 0
      ? base * (0.75 + 0.5 * affection)
      : base * (1.15 - 0.3 * independence)
    scaled = clamp(scaled, -this.cfg.maxStepDelta, this.cfg.maxStepDelta)

    let reason: RelationshipReason = event.kind
    if (scaled > 0) {
      const used = this.sumPositiveGain()
      const remaining = Math.max(0, this.cfg.maxPositiveGainPerHour - used)
      if (remaining <= 0) {
        this.lastEventAtMs[event.kind] = now
        this.lastInteractionSimMs = now
        this.lastSnapshot = this.makeSnapshot('hourly-cap', now)
        return this.lastSnapshot
      }
      scaled = Math.min(scaled, remaining)
      this.positiveGains.push({ atMs: now, amount: scaled })
    }

    this.currentBond = roundBond(clamp(this.currentBond + scaled, this.cfg.minBond, this.cfg.maxBond))
    this.lastEventAtMs[event.kind] = now
    this.lastInteractionSimMs = now
    this.lastSnapshot = this.makeSnapshot(reason, now)
    return this.lastSnapshot
  }

  /** 模拟步推进：仅在超出宽限期的长期无互动后缓慢向 neglectFloor 衰减。 */
  step(input: RelationshipStepInput): RelationshipSnapshot {
    if (!Number.isFinite(input.simTimeMs) || input.simTimeMs < 0 || !Number.isFinite(input.deltaMs) || input.deltaMs <= 0) {
      return this.lastSnapshot
    }
    const now = input.simTimeMs
    this.handleClockRegression(now)
    this.lastSimTimeMs = now
    this.trimHourlyWindow(now)

    const idleMs = now - this.lastInteractionSimMs
    if (idleMs <= this.cfg.neglectGraceMs || this.currentBond <= this.cfg.neglectFloor) {
      this.lastSnapshot = this.makeSnapshot('hold', now)
      return this.lastSnapshot
    }
    const independence = clamp(input.traits?.independence ?? 0.5, 0, 1)
    const decayScale = 1.15 - 0.5 * independence
    const rawDecay = this.cfg.neglectDecayPerHour * decayScale * (input.deltaMs / MS_PER_HOUR)
    const decay = Math.min(this.cfg.maxStepDelta, Math.max(0, rawDecay))
    const next = Math.max(this.cfg.neglectFloor, this.currentBond - decay)
    this.currentBond = roundBond(clamp(next, this.cfg.minBond, this.cfg.maxBond))
    this.lastSnapshot = this.makeSnapshot('neglect-decay', now)
    return this.lastSnapshot
  }

  toSnapshot(): RelationshipEngineSnapshot {
    return Object.freeze({
      v: 1,
      bond: this.currentBond,
      lastInteractionSimMs: this.lastInteractionSimMs,
      lastSimTimeMs: this.lastSimTimeMs,
      lastEventAtMs: Object.freeze({ ...this.lastEventAtMs }),
      positiveGains: Object.freeze(this.positiveGains.map(entry => Object.freeze({ ...entry }))),
    })
  }

  static fromSnapshot(
    data: RelationshipEngineSnapshot,
    config?: Partial<RelationshipEngineConfig>,
  ): RelationshipEngine {
    if (data.v !== 1 || !Number.isFinite(data.bond)) {
      throw new Error('relationship-snapshot-invalid')
    }
    const engine = new RelationshipEngine(config)
    if (data.bond < engine.cfg.minBond || data.bond > engine.cfg.maxBond) {
      throw new Error('relationship-snapshot-bond-out-of-range')
    }
    engine.currentBond = roundBond(data.bond)
    engine.lastInteractionSimMs =
      Number.isFinite(data.lastInteractionSimMs) && data.lastInteractionSimMs >= 0
        ? data.lastInteractionSimMs
        : 0
    engine.lastSimTimeMs =
      Number.isFinite(data.lastSimTimeMs) && data.lastSimTimeMs >= 0
        ? data.lastSimTimeMs
        : engine.lastInteractionSimMs
    if (data.lastEventAtMs !== null && typeof data.lastEventAtMs === 'object') {
      for (const [key, value] of Object.entries(data.lastEventAtMs)) {
        if (EVENT_KINDS.has(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          engine.lastEventAtMs[key as RelationshipEventKind] = value
        }
      }
    }
    if (Array.isArray(data.positiveGains)) {
      engine.positiveGains = data.positiveGains
        .filter(item => Number.isFinite(item.atMs) && item.atMs >= 0 && Number.isFinite(item.amount) && item.amount > 0)
        .map(item => ({ atMs: item.atMs, amount: item.amount }))
    }
    engine.lastSnapshot = engine.makeSnapshot('init', engine.lastSimTimeMs)
    return engine
  }

  private handleClockRegression(now: number): void {
    if (now >= this.lastSimTimeMs) return
    this.positiveGains = []
    this.lastInteractionSimMs = Math.min(this.lastInteractionSimMs, now)
  }

  private trimHourlyWindow(now: number): void {
    while (this.positiveGains.length > 0) {
      const oldest = this.positiveGains[0]
      if (oldest === undefined || now - oldest.atMs < MS_PER_HOUR) break
      this.positiveGains.shift()
    }
  }

  private sumPositiveGain(): number {
    let total = 0
    for (const item of this.positiveGains) total += item.amount
    return total
  }

  private makeSnapshot(reason: RelationshipReason, simTimeMs: number): RelationshipSnapshot {
    return Object.freeze({
      bond: this.currentBond,
      tier: bondTierFor(this.currentBond),
      lastInteractionSimMs: this.lastInteractionSimMs,
      positiveGainThisHour: roundBond(this.sumPositiveGain()),
      reason,
      simTimeMs,
    })
  }
}
