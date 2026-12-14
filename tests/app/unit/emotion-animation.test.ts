// 情绪-动画映射表与情绪/人格/亲密度-行为映射表单元测试（v1_1.md Phase 4）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { EMOTION_TYPES } from '../../../electron/main/services/emotion/emotion-engine.js'
import {
  BOND_BEHAVIOR_WEIGHTS,
  EMOTION_BEHAVIOR_WEIGHTS,
  PERSONALITY_BEHAVIOR_WEIGHTS,
  scoreBehaviorState,
} from '../../../electron/main/services/behavior/behavior-engine.js'
import { deriveBehaviorInputs } from '../../../electron/main/services/behavior/behavior-inputs.js'
import { DEFAULT_CORE_STATE } from '../../../electron/main/state/state-manager.js'
import {
  EMOTION_ANIMATION_MAP,
  finEnergyFor,
  resolveEmotionMotion,
} from '../../../src/renderer/character/expression.js'

describe('情绪 → 动画表现映射表（expression.ts）', () => {
  it('全部 8 种 EmotionType 均有合法映射项', () => {
    for (const emotion of EMOTION_TYPES) {
      const profile = EMOTION_ANIMATION_MAP[emotion]
      assert.ok(profile !== undefined, `缺少 ${emotion} 动画配置`)
      assert.ok(profile.breathPeriodFactor > 0)
      assert.ok(profile.finEnergyFactor > 0)
      assert.ok(profile.forcedEyelid >= 0 && profile.forcedEyelid <= 1)
    }
  })

  it('resolveEmotionMotion 按情绪强度在 neutral 与目标情绪之间线性插值', () => {
    const atZero = resolveEmotionMotion('excited', 0)
    const atHalf = resolveEmotionMotion('excited', 0.5)
    const atFull = resolveEmotionMotion('excited', 1)
    assert.deepEqual(atZero, EMOTION_ANIMATION_MAP.neutral)
    assert.deepEqual(atFull, EMOTION_ANIMATION_MAP.excited)
    assert.ok(atHalf.finEnergyFactor > atZero.finEnergyFactor)
    assert.ok(atHalf.finEnergyFactor < atFull.finEnergyFactor)

    // 越界与非法值安全兜底。
    assert.deepEqual(resolveEmotionMotion('sleepy', 99), EMOTION_ANIMATION_MAP.sleepy)
    assert.deepEqual(resolveEmotionMotion('unknown' as never, 1), EMOTION_ANIMATION_MAP.neutral)
  })

  it('finEnergyFor 遵循拖拽最高、睡眠最低、活动与情绪叠加的规则', () => {
    const excited = resolveEmotionMotion('excited', 1)
    const sleepy = resolveEmotionMotion('sleepy', 1)
    assert.equal(finEnergyFor('idle', excited, true), 2.1)
    assert.ok(finEnergyFor('play', excited, false) > finEnergyFor('idle', sleepy, false))
    assert.ok(finEnergyFor('sleep', excited, false) <= 0.3)
  })
})

describe('情绪 / 人格 / 亲密度 → 行为评分映射表', () => {
  it('三张行为映射表完整导出且亲密度以 50 为零点单向影响 approach', () => {
    for (const emotion of EMOTION_TYPES) {
      assert.ok(EMOTION_BEHAVIOR_WEIGHTS[emotion] !== undefined)
    }
    assert.ok(PERSONALITY_BEHAVIOR_WEIGHTS.always.playfulness.play === 20)
    assert.ok((BOND_BEHAVIOR_WEIGHTS.approach ?? 0) > 0)

    const neutralInputs = deriveBehaviorInputs({
      simTimeMs: 0,
      state: { ...DEFAULT_CORE_STATE, bond: 50 },
      interactionMode: 'none',
      hourOfDay: 15,
      userReturned: false,
      emotionIntensity: 0.5,
    })
    const highBondInputs = deriveBehaviorInputs({
      simTimeMs: 0,
      state: { ...DEFAULT_CORE_STATE, bond: 95 },
      interactionMode: 'none',
      hourOfDay: 15,
      userReturned: false,
      emotionIntensity: 0.5,
    })
    const lowBondInputs = deriveBehaviorInputs({
      simTimeMs: 0,
      state: { ...DEFAULT_CORE_STATE, bond: 5 },
      interactionMode: 'none',
      hourOfDay: 15,
      userReturned: false,
      emotionIntensity: 0.5,
    })

    const at50 = scoreBehaviorState('approach', neutralInputs)
    const at95 = scoreBehaviorState('approach', highBondInputs)
    const at5 = scoreBehaviorState('approach', lowBondInputs)
    assert.equal(at50.bond, 0)
    assert.ok(at95.bond > 0)
    assert.ok(at5.bond < 0)
    assert.ok(at95.total > at50.total && at50.total > at5.total)
  })
})
