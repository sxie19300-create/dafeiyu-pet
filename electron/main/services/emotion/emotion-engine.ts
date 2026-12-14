// EmotionEngine：当前情绪与强度的唯一所有者（SPEC 2.2-4 / 11.1）。
//
// 架构边界（防止循环自激）：
//   - 本模块只读取需求（needs）、亲密度（bond）、只读人格特质（traits）与离散互动事件，
//     **绝不读取 BehaviorState，也不直接切换行为**；
//   - 情绪随模拟时间自然衰减回 neutral，形成负反馈稳态：
//     低精力 → sleepy → BehaviorEngine 选 sleep → LifeEngine 恢复精力 → sleepy 压力消失并衰减；
//   - 所有时间均来自模拟时钟 simTimeMs（不读 Date.now），保证同一事件流 100% 可重放。

import type { EmotionType, PersonalityTraits } from '../../../../src/shared/contracts.js'

export const EMOTION_TYPES = [
  'happy',
  'sad',
  'angry',
  'shy',
  'sleepy',
  'curious',
  'excited',
  'neutral',
] as const satisfies readonly EmotionType[]

export function isEmotionType(value: unknown): value is EmotionType {
  return typeof value === 'string' && (EMOTION_TYPES as readonly string[]).includes(value)
}

export type EmotionEventKind =
  | 'poke-head'
  | 'poke-face'
  | 'poke-body'
  | 'poke-fin'
  | 'gentle-drag'
  | 'rough-drag'
  | 'chat-message'
  | 'user-return'
  | 'play-burst'

export type EmotionReason =
  | 'init'
  | 'hold'
  | 'decay'
  | 'decay-neutral'
  | 'invalid-input'
  | 'need-sleepy'
  | 'need-curious'
  | 'need-sad'
  | 'need-happy'
  | 'rapid-poke'
  | EmotionEventKind

export type EmotionNeedsInput = Readonly<{
  energy: number
  curiosity: number
  boredom: number
  socialNeed: number
}>

export type EmotionEvent = Readonly<{
  kind: EmotionEventKind
  simTimeMs: number
  bond?: number
  traits?: Readonly<PersonalityTraits>
}>

export type EmotionStepInput = Readonly<{
  needs: EmotionNeedsInput
  bond: number
  traits: Readonly<PersonalityTraits>
  simTimeMs: number
  deltaMs: number
}>

export type EmotionSnapshot = Readonly<{
  emotion: EmotionType
  /** 情绪强度 0–1；neutral 恒为 0。 */
  intensity: number
  /** 进入当前情绪的模拟时刻（ms）。 */
  sinceMs: number
  /** 本次变化的脱敏原因短语。 */
  reason: EmotionReason
  changed: boolean
  simTimeMs: number
}>

export type EmotionEngineSnapshot = Readonly<{
  v: 1
  emotion: EmotionType
  intensity: number
  sinceMs: number
  lastSimTimeMs: number
  recentPokeTimesMs: readonly number[]
}>

export type EmotionEngineConfig = Readonly<{
  /** 各情绪衰减半衰期（模拟 ms），决定情绪自然平复的快慢。 */
  halfLifeMs: Readonly<Record<EmotionType, number>>
  /** 强度跌破该阈值时回归 neutral。 */
  neutralThreshold: number
  /** 非紧急情况下，单次情绪的最短保持时长（模拟 ms），防闪烁。 */
  minHoldMs: number
  /** 背景需求情绪取代当前情绪所需的最小强度余量。 */
  switchMargin: number
  /** 连续戳判定窗口（ms）与阈值次数。 */
  rapidPokeWindowMs: number
  rapidPokeThreshold: number
}>

export const DEFAULT_EMOTION_HALF_LIFE_MS: Readonly<Record<EmotionType, number>> = Object.freeze({
  happy: 120_000,
  sad: 150_000,
  angry: 60_000,
  shy: 50_000,
  sleepy: 180_000,
  curious: 90_000,
  excited: 45_000,
  neutral: 60_000,
})

export const DEFAULT_EMOTION_CONFIG: EmotionEngineConfig = Object.freeze({
  halfLifeMs: DEFAULT_EMOTION_HALF_LIFE_MS,
  neutralThreshold: 0.14,
  minHoldMs: 6_000,
  switchMargin: 0.14,
  rapidPokeWindowMs: 10_000,
  rapidPokeThreshold: 4,
})

const EVENT_KINDS: ReadonlySet<string> = new Set<EmotionEventKind>([
  'poke-head',
  'poke-face',
  'poke-body',
  'poke-fin',
  'gentle-drag',
  'rough-drag',
  'chat-message',
  'user-return',
  'play-burst',
])

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function resolveConfig(partial?: Partial<EmotionEngineConfig>): EmotionEngineConfig {
  if (partial === undefined) return DEFAULT_EMOTION_CONFIG
  const halfLifeMs = { ...DEFAULT_EMOTION_HALF_LIFE_MS, ...partial.halfLifeMs }
  for (const emotion of EMOTION_TYPES) {
    const value = halfLifeMs[emotion]
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`[emotion-engine] halfLifeMs.${emotion} 必须是正数`)
    }
  }
  const neutralThreshold = partial.neutralThreshold ?? DEFAULT_EMOTION_CONFIG.neutralThreshold
  const minHoldMs = partial.minHoldMs ?? DEFAULT_EMOTION_CONFIG.minHoldMs
  const switchMargin = partial.switchMargin ?? DEFAULT_EMOTION_CONFIG.switchMargin
  if (!Number.isFinite(neutralThreshold) || neutralThreshold < 0 || neutralThreshold >= 1) {
    throw new RangeError('[emotion-engine] neutralThreshold 必须在 [0, 1) 内')
  }
  if (!Number.isFinite(minHoldMs) || minHoldMs < 0) {
    throw new RangeError('[emotion-engine] minHoldMs 必须是非负数')
  }
  if (!Number.isFinite(switchMargin) || switchMargin < 0) {
    throw new RangeError('[emotion-engine] switchMargin 必须是非负数')
  }
  return Object.freeze({
    halfLifeMs: Object.freeze(halfLifeMs),
    neutralThreshold,
    minHoldMs,
    switchMargin,
    rapidPokeWindowMs: Math.max(1000, partial.rapidPokeWindowMs ?? DEFAULT_EMOTION_CONFIG.rapidPokeWindowMs),
    rapidPokeThreshold: Math.max(2, Math.floor(partial.rapidPokeThreshold ?? DEFAULT_EMOTION_CONFIG.rapidPokeThreshold)),
  })
}

type MoodCandidate = Readonly<{
  emotion: EmotionType
  intensity: number
  reason: EmotionReason
  urgent: boolean
}>

/** 从需求与亲密度推导背景情绪压力（纯函数，不读 BehaviorState）。 */
function deriveNeedPressure(
  needs: EmotionNeedsInput,
  bond: number,
  traits: Readonly<PersonalityTraits>,
): MoodCandidate | null {
  const candidates: MoodCandidate[] = []
  if (needs.energy < 28) {
    const strength = clamp01(0.28 + ((28 - needs.energy) / 28) * 0.65)
    candidates.push({
      emotion: 'sleepy',
      intensity: strength,
      reason: 'need-sleepy',
      urgent: needs.energy <= 12,
    })
  }
  if (needs.curiosity > 65 && needs.energy > 28) {
    const strength = clamp01(0.26 + ((needs.curiosity - 65) / 35) * 0.5)
    candidates.push({ emotion: 'curious', intensity: strength, reason: 'need-curious', urgent: false })
  }
  if (needs.socialNeed > 72) {
    const softness = 1 - 0.35 * clamp01(traits.independence)
    const strength = clamp01((0.28 + ((needs.socialNeed - 72) / 28) * 0.48) * softness)
    candidates.push({ emotion: 'sad', intensity: strength, reason: 'need-sad', urgent: false })
  }
  if (needs.energy > 72 && needs.boredom < 30 && bond >= 60) {
    const warmth = clamp01(0.24 + ((bond - 60) / 40) * 0.25 + 0.1 * clamp01(traits.affection))
    candidates.push({ emotion: 'happy', intensity: warmth, reason: 'need-happy', urgent: false })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.intensity - a.intensity)
  return candidates[0] ?? null
}

function isPokeEvent(kind: EmotionEventKind): boolean {
  return kind === 'poke-head' || kind === 'poke-face' || kind === 'poke-body' || kind === 'poke-fin'
}

/** 根据互动事件、当前亲密度与人格特质，推导目标情绪与冲量强度。 */
function resolveEventEmotion(
  kind: EmotionEventKind,
  bond: number,
  traits: Readonly<PersonalityTraits> | undefined,
  rapidPoke: boolean,
): Readonly<{ emotion: EmotionType; intensity: number; reason: EmotionReason }> {
  const affection = clamp01(traits?.affection ?? 0.5)
  const playfulness = clamp01(traits?.playfulness ?? 0.5)
  if (rapidPoke) {
    // 连续高频戳：高亲密/高亲昵偏向害羞撒娇，否则发小脾气。
    const emotion: EmotionType = bond >= 65 && affection >= 0.55 ? 'shy' : 'angry'
    return { emotion, intensity: 0.72, reason: 'rapid-poke' }
  }
  switch (kind) {
    case 'poke-head':
      return bond < 35
        ? { emotion: 'shy', intensity: 0.58, reason: kind }
        : { emotion: 'happy', intensity: clamp01(0.55 + 0.25 * affection), reason: kind }
    case 'poke-face':
      return bond >= 65
        ? { emotion: 'happy', intensity: 0.62, reason: kind }
        : { emotion: 'shy', intensity: 0.65, reason: kind }
    case 'poke-body':
      return { emotion: 'curious', intensity: 0.52, reason: kind }
    case 'poke-fin':
      return { emotion: 'excited', intensity: clamp01(0.5 + 0.25 * playfulness), reason: kind }
    case 'gentle-drag':
      return { emotion: 'curious', intensity: 0.48, reason: kind }
    case 'rough-drag':
      return { emotion: 'angry', intensity: 0.75, reason: kind }
    case 'chat-message':
      return { emotion: 'happy', intensity: clamp01(0.5 + 0.2 * affection), reason: kind }
    case 'user-return':
      return bond >= 55
        ? { emotion: 'excited', intensity: 0.68, reason: kind }
        : { emotion: 'happy', intensity: 0.52, reason: kind }
    case 'play-burst':
      return { emotion: 'excited', intensity: clamp01(0.55 + 0.25 * playfulness), reason: kind }
  }
}

export class EmotionEngine {
  private readonly cfg: EmotionEngineConfig
  private currentEmotion: EmotionType = 'neutral'
  private currentIntensity = 0
  private emotionSinceMs = 0
  private lastSimTimeMs = 0
  private recentPokeTimesMs: number[] = []
  private lastSnapshot: EmotionSnapshot

  constructor(config?: Partial<EmotionEngineConfig>) {
    this.cfg = resolveConfig(config)
    this.lastSnapshot = this.makeSnapshot('init', false, 0)
  }

  get emotion(): EmotionType {
    return this.currentEmotion
  }

  get intensity(): number {
    return this.currentIntensity
  }

  get snapshot(): EmotionSnapshot {
    return this.lastSnapshot
  }

  /** 处理一次离散互动事件；立即产生或加强对应情绪（绝不改写 BehaviorState）。 */
  applyEvent(event: EmotionEvent): EmotionSnapshot {
    if (!EVENT_KINDS.has(event.kind) || !Number.isFinite(event.simTimeMs) || event.simTimeMs < 0) {
      return this.makeSnapshot('invalid-input', false, this.lastSimTimeMs)
    }
    const now = event.simTimeMs
    this.handleClockRegression(now)
    this.lastSimTimeMs = now

    let rapidPoke = false
    if (isPokeEvent(event.kind)) {
      this.recentPokeTimesMs.push(now)
      this.trimPokeWindow(now)
      rapidPoke = this.recentPokeTimesMs.length >= this.cfg.rapidPokeThreshold
    }

    const bond = Number.isFinite(event.bond) ? Math.min(100, Math.max(0, event.bond as number)) : 50
    const resolved = resolveEventEmotion(event.kind, bond, event.traits, rapidPoke)
    const changed = resolved.emotion !== this.currentEmotion
    if (changed) {
      this.currentEmotion = resolved.emotion
      this.currentIntensity = round3(clamp01(resolved.intensity))
      this.emotionSinceMs = now
    } else {
      // 同情绪叠加采用有界融合，避免无限累加或突变。
      const boosted = Math.max(this.currentIntensity, resolved.intensity) + 0.08 * (1 - this.currentIntensity)
      this.currentIntensity = round3(clamp01(boosted))
    }
    this.lastSnapshot = this.makeSnapshot(resolved.reason, changed, now)
    return this.lastSnapshot
  }

  /** 按模拟步推进衰减与背景需求情绪（单向读取 needs/bond/traits，不读 behavior）。 */
  step(input: EmotionStepInput): EmotionSnapshot {
    if (!this.isValidStep(input)) return this.lastSnapshot
    const now = input.simTimeMs
    this.handleClockRegression(now)
    this.lastSimTimeMs = now
    this.trimPokeWindow(now)

    const previous = this.currentEmotion
    let reason: EmotionReason = 'hold'

    // 1. 当前非中性情绪按半衰期自然衰减。
    if (this.currentEmotion !== 'neutral') {
      const halfLife = this.cfg.halfLifeMs[this.currentEmotion]
      const decayFactor = Math.pow(0.5, input.deltaMs / halfLife)
      const decayed = round3(clamp01(this.currentIntensity * decayFactor))
      if (decayed < this.cfg.neutralThreshold) {
        this.currentEmotion = 'neutral'
        this.currentIntensity = 0
        this.emotionSinceMs = now
        reason = 'decay-neutral'
      } else {
        this.currentIntensity = decayed
        reason = 'decay'
      }
    }

    // 2. 背景需求情绪：只在满足最短保持且超过切换余量（或精力极低紧急态）时介入。
    const pressure = deriveNeedPressure(input.needs, input.bond, input.traits)
    if (pressure !== null) {
      const heldLongEnough = now - this.emotionSinceMs >= this.cfg.minHoldMs
      if (pressure.emotion === this.currentEmotion) {
        // 同情绪：向背景压力温和靠拢，不瞬间跳满，也不阻断衰减（当压力消失时自然平复）。
        const target = Math.max(this.currentIntensity, pressure.intensity)
        this.currentIntensity = round3(clamp01(this.currentIntensity + (target - this.currentIntensity) * 0.25))
      } else if (
        pressure.urgent ||
        (heldLongEnough && pressure.intensity >= this.currentIntensity + this.cfg.switchMargin)
      ) {
        this.currentEmotion = pressure.emotion
        this.currentIntensity = round3(clamp01(pressure.intensity))
        this.emotionSinceMs = now
        reason = pressure.reason
      }
    }

    const changed = this.currentEmotion !== previous
    this.lastSnapshot = this.makeSnapshot(reason, changed, now)
    return this.lastSnapshot
  }

  toSnapshot(): EmotionEngineSnapshot {
    return Object.freeze({
      v: 1,
      emotion: this.currentEmotion,
      intensity: this.currentIntensity,
      sinceMs: this.emotionSinceMs,
      lastSimTimeMs: this.lastSimTimeMs,
      recentPokeTimesMs: Object.freeze([...this.recentPokeTimesMs]),
    })
  }

  static fromSnapshot(
    data: EmotionEngineSnapshot,
    config?: Partial<EmotionEngineConfig>,
  ): EmotionEngine {
    if (data.v !== 1 || !isEmotionType(data.emotion)) {
      throw new Error('emotion-snapshot-invalid')
    }
    if (!Number.isFinite(data.intensity) || data.intensity < 0 || data.intensity > 1) {
      throw new Error('emotion-snapshot-intensity-invalid')
    }
    const engine = new EmotionEngine(config)
    engine.currentEmotion = data.emotion
    engine.currentIntensity = data.emotion === 'neutral' ? 0 : round3(clamp01(data.intensity))
    engine.emotionSinceMs = Number.isFinite(data.sinceMs) && data.sinceMs >= 0 ? data.sinceMs : 0
    engine.lastSimTimeMs =
      Number.isFinite(data.lastSimTimeMs) && data.lastSimTimeMs >= 0
        ? data.lastSimTimeMs
        : engine.emotionSinceMs
    engine.recentPokeTimesMs = Array.isArray(data.recentPokeTimesMs)
      ? data.recentPokeTimesMs.filter(time => Number.isFinite(time) && time >= 0)
      : []
    engine.lastSnapshot = engine.makeSnapshot('init', false, engine.lastSimTimeMs)
    return engine
  }

  private isValidStep(input: EmotionStepInput): boolean {
    if (!Number.isFinite(input.simTimeMs) || input.simTimeMs < 0) return false
    if (!Number.isFinite(input.deltaMs) || input.deltaMs <= 0) return false
    if (!Number.isFinite(input.bond)) return false
    const { energy, curiosity, boredom, socialNeed } = input.needs
    return (
      Number.isFinite(energy) &&
      Number.isFinite(curiosity) &&
      Number.isFinite(boredom) &&
      Number.isFinite(socialNeed)
    )
  }

  private handleClockRegression(now: number): void {
    if (now >= this.lastSimTimeMs) return
    this.recentPokeTimesMs = []
    this.emotionSinceMs = Math.min(this.emotionSinceMs, now)
  }

  private trimPokeWindow(now: number): void {
    const windowMs = this.cfg.rapidPokeWindowMs
    while (this.recentPokeTimesMs.length > 0) {
      const oldest = this.recentPokeTimesMs[0]
      if (oldest === undefined || now - oldest < windowMs) break
      this.recentPokeTimesMs.shift()
    }
  }

  private makeSnapshot(reason: EmotionReason, changed: boolean, simTimeMs: number): EmotionSnapshot {
    return Object.freeze({
      emotion: this.currentEmotion,
      intensity: this.currentIntensity,
      sinceMs: this.emotionSinceMs,
      reason,
      changed,
      simTimeMs,
    })
  }
}
