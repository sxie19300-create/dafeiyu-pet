// 情绪 / 人格 / 亲密度 → 行为评分权重映射表（SPEC 8.2 / 9.3 / 11.1 / 11.2）。
//
// 为什么把三张映射表独立成纯数据表：
//   - Phase 4 明确要求“情绪-动画与人格-行为映射表”可审计、可单测；
//   - 所有权重只影响 BehaviorEngine 的候选打分，绝不直接切换状态（唯一状态机红线）；
//   - 亲密度以中性值 50 为零点（归一化到 [-1, 1]），bond=50 时零偏移，高亲密偏向主动社交/玩耍，
//     低亲密偏向保持距离/独立探索。

import type {
  BehaviorState,
  EmotionType,
  PersonalityTraits,
} from '../../../../src/shared/contracts.js'

export type BehaviorWeightMap = Readonly<Partial<Record<BehaviorState, number>>>

/** 情绪 → 行为权重映射表（按 emotionIntensity 0–1 线性缩放）。 */
export const EMOTION_BEHAVIOR_WEIGHTS: Readonly<Record<EmotionType, BehaviorWeightMap>> = Object.freeze({
  sleepy: Object.freeze({ sleep: 25, rest: 12 }),
  curious: Object.freeze({ explore: 22, play: 6 }),
  excited: Object.freeze({ play: 20, wander: 10, approach: 6 }),
  happy: Object.freeze({ play: 12, approach: 8, wander: 4 }),
  sad: Object.freeze({ rest: 14, approach: 8, idle: 5, play: -6 }),
  angry: Object.freeze({ wander: 10, idle: 6, approach: -10 }),
  shy: Object.freeze({ idle: 10, rest: 4, approach: -4 }),
  neutral: Object.freeze({}),
})

/**
 * 人格特质 → 行为权重系数表（SPEC 11.2，traits ∈ [0, 1]）。
 * nightOwl 仅在夜间时段（22:00–06:00）生效，抵消夜间睡眠倾向并提升夜间活动倾向。
 */
export const PERSONALITY_BEHAVIOR_WEIGHTS: Readonly<{
  always: Readonly<Record<keyof PersonalityTraits, BehaviorWeightMap>>
  nightOnly: Readonly<Partial<Record<keyof PersonalityTraits, BehaviorWeightMap>>>
}> = Object.freeze({
  always: Object.freeze({
    playfulness: Object.freeze({ play: 20, wander: 5, idle: -6 }),
    affection: Object.freeze({ approach: 15 }),
    independence: Object.freeze({ wander: 6, explore: 8, approach: -12 }),
    nightOwl: Object.freeze({}),
  }),
  nightOnly: Object.freeze({
    nightOwl: Object.freeze({ play: 10, wander: 5, sleep: -25 }),
  }),
})

/**
 * 亲密度 → 行为权重映射表（SPEC 8.2：bond 只影响权重，不直接切换状态）。
 * 与 normalizedBond = (bond - 50) / 50 ∈ [-1, 1] 相乘：
 *   - bond = 100（+1）：approach +12、play +4、idle -3；
 *   - bond = 50（0）：全部 0 偏移；
 *   - bond = 0（-1）：approach -12、play -4、idle +3、explore +4。
 */
export const BOND_BEHAVIOR_WEIGHTS: BehaviorWeightMap = Object.freeze({
  approach: 12,
  play: 4,
  idle: -3,
  explore: -4,
})

const TRAIT_KEYS: readonly (keyof PersonalityTraits)[] = [
  'playfulness',
  'affection',
  'independence',
  'nightOwl',
] as const

export function emotionBehaviorDelta(
  state: BehaviorState,
  emotion: EmotionType,
  intensity: number,
): number {
  const table = EMOTION_BEHAVIOR_WEIGHTS[emotion]
  if (table === undefined) return 0
  const weight = table[state]
  if (weight === undefined || !Number.isFinite(intensity)) return 0
  return weight * intensity
}

export function personalityBehaviorDelta(
  state: BehaviorState,
  traits: Readonly<PersonalityTraits>,
  night: boolean,
): number {
  let total = 0
  for (const key of TRAIT_KEYS) {
    const traitValue = traits[key]
    if (!Number.isFinite(traitValue)) continue
    const alwaysWeight = PERSONALITY_BEHAVIOR_WEIGHTS.always[key][state]
    if (alwaysWeight !== undefined) total += alwaysWeight * traitValue
    if (night) {
      const nightWeight = PERSONALITY_BEHAVIOR_WEIGHTS.nightOnly[key]?.[state]
      if (nightWeight !== undefined) total += nightWeight * traitValue
    }
  }
  return total
}

export function bondBehaviorDelta(state: BehaviorState, bond: number): number {
  const weight = BOND_BEHAVIOR_WEIGHTS[state]
  if (weight === undefined || !Number.isFinite(bond)) return 0
  const clamped = bond < 0 ? 0 : bond > 100 ? 100 : bond
  const normalized = (clamped - 50) / 50
  return weight * normalized
}
