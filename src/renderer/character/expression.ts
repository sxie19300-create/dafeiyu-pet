// 情绪 → 动画表现映射表（SPEC 11.1 / 第 4 章 / 第 18 章 expression.ts）。
//
// 纯数据 + 纯函数，不碰 DOM、不做任何行为决策：
//   - 8 种 EmotionType 全部显式入表，编译期满足 Record<EmotionType, EmotionAnimationProfile>；
//   - Layered2DRenderer 用 resolveEmotionMotion(expression, intensity) 把目标情绪与 neutral
//     按情绪强度线性插值，既保留自然过渡，又能被纯 Node 单元测试逐项断言。

import type {
  CharacterAction,
  EmotionAnimationProfile,
  EmotionType,
} from '../../shared/contracts.js'

export const EMOTION_ANIMATION_MAP: Readonly<Record<EmotionType, EmotionAnimationProfile>> = Object.freeze({
  neutral: Object.freeze({
    breathPeriodFactor: 1.0,
    breathScaleFactor: 1.0,
    finEnergyFactor: 1.0,
    forcedEyelid: 0,
    leanBiasRad: 0,
    gazeBiasY: 0,
    bounceFactor: 1.0,
    blushFactor: 0,
  }),
  happy: Object.freeze({
    breathPeriodFactor: 0.92,
    breathScaleFactor: 1.12,
    finEnergyFactor: 1.5,
    forcedEyelid: 0,
    leanBiasRad: 0.03,
    gazeBiasY: -0.08,
    bounceFactor: 1.28,
    blushFactor: 0.7,
  }),
  sad: Object.freeze({
    breathPeriodFactor: 1.28,
    breathScaleFactor: 0.85,
    finEnergyFactor: 0.6,
    forcedEyelid: 0.18,
    leanBiasRad: -0.07,
    gazeBiasY: 0.28,
    bounceFactor: 0.55,
    blushFactor: 0,
  }),
  angry: Object.freeze({
    breathPeriodFactor: 0.78,
    breathScaleFactor: 1.2,
    finEnergyFactor: 1.7,
    forcedEyelid: 0.12,
    leanBiasRad: -0.05,
    gazeBiasY: -0.04,
    bounceFactor: 1.15,
    blushFactor: 0.35,
  }),
  shy: Object.freeze({
    breathPeriodFactor: 1.06,
    breathScaleFactor: 0.92,
    finEnergyFactor: 0.8,
    forcedEyelid: 0.14,
    leanBiasRad: 0.08,
    gazeBiasY: 0.16,
    bounceFactor: 0.85,
    blushFactor: 1.0,
  }),
  sleepy: Object.freeze({
    breathPeriodFactor: 1.7,
    breathScaleFactor: 1.15,
    finEnergyFactor: 0.45,
    forcedEyelid: 0.55,
    leanBiasRad: 0.05,
    gazeBiasY: 0.2,
    bounceFactor: 0.4,
    blushFactor: 0.15,
  }),
  curious: Object.freeze({
    breathPeriodFactor: 0.96,
    breathScaleFactor: 1.02,
    finEnergyFactor: 1.2,
    forcedEyelid: 0,
    leanBiasRad: 0.11,
    gazeBiasY: -0.1,
    bounceFactor: 1.1,
    blushFactor: 0.2,
  }),
  excited: Object.freeze({
    breathPeriodFactor: 0.76,
    breathScaleFactor: 1.28,
    finEnergyFactor: 1.85,
    forcedEyelid: 0,
    leanBiasRad: 0.04,
    gazeBiasY: -0.12,
    bounceFactor: 1.45,
    blushFactor: 0.8,
  }),
})

function clamp01(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function lerp(from: number, to: number, t: number): number {
  return from + (to - from) * t
}

/**
 * 按情绪与强度（0–1）解析动画参数：在 neutral 与目标情绪之间线性插值。
 * 未知情绪退化为 neutral；未传强度按 0.5 处理（兼容旧快照）。
 */
export function resolveEmotionMotion(
  emotion: EmotionType,
  intensity?: number,
): EmotionAnimationProfile {
  const base = EMOTION_ANIMATION_MAP.neutral
  const target = EMOTION_ANIMATION_MAP[emotion]
  if (target === undefined || emotion === 'neutral') return base
  const t = clamp01(intensity, 0.5)
  if (t <= 0) return base
  if (t >= 1) return target
  return Object.freeze({
    breathPeriodFactor: lerp(base.breathPeriodFactor, target.breathPeriodFactor, t),
    breathScaleFactor: lerp(base.breathScaleFactor, target.breathScaleFactor, t),
    finEnergyFactor: lerp(base.finEnergyFactor, target.finEnergyFactor, t),
    forcedEyelid: lerp(base.forcedEyelid, target.forcedEyelid, t),
    leanBiasRad: lerp(base.leanBiasRad, target.leanBiasRad, t),
    gazeBiasY: lerp(base.gazeBiasY, target.gazeBiasY, t),
    bounceFactor: lerp(base.bounceFactor, target.bounceFactor, t),
    blushFactor: lerp(base.blushFactor, target.blushFactor, t),
  })
}

/** 综合动作、拖拽与情绪映射得出鱼鳍摆动能量（纯函数，取代 puppet.ts 硬编码分支）。 */
export function finEnergyFor(
  action: CharacterAction | undefined,
  profile: EmotionAnimationProfile,
  dragging: boolean,
): number {
  if (dragging) return 2.1
  if (action === 'sleep') return Math.min(profile.finEnergyFactor, 0.3)
  let actionFactor = 1
  if (action === 'walk' || action === 'jump' || action === 'play') actionFactor = 1.35
  else if (action === 'stretch') actionFactor = 0.85
  return Math.max(0.25, Math.min(2.4, profile.finEnergyFactor * actionFactor))
}
