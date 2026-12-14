// 行为输入派生（Main 内部纯函数）的单元测试。
//
// 这一层是"权威生命状态 → 决策输入"的唯一翻译点：它必须只做转换、不做决策，
// 并且对越界/非法的时间与人格值保持确定性（不能把 NaN 带进决策引擎）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DEFAULT_CORE_STATE, type CoreState } from '../../../electron/main/state/state-manager.js'
import { deriveBehaviorInputs, localHourOf } from '../../../electron/main/services/behavior/behavior-inputs.js'

const baseState: CoreState = {
  ...DEFAULT_CORE_STATE,
  needs: { energy: 12, curiosity: 88, boredom: 71, socialNeed: 76 },
  emotion: 'curious',
  personality: {
    coreIdentity: DEFAULT_CORE_STATE.personality.coreIdentity,
    traits: { playfulness: 0.9, affection: 0.2, independence: 0.6, nightOwl: 0.8 },
  },
}

describe('deriveBehaviorInputs', () => {
  it('逐字段搬运权威状态，不做任何决策/改写', () => {
    const inputs = deriveBehaviorInputs({
      simTimeMs: 123_000,
      state: baseState,
      interactionMode: 'none',
      hourOfDay: 3,
      userReturned: true,
    })
    assert.equal(inputs.simTimeMs, 123_000)
    assert.deepEqual(inputs.needs, { energy: 12, curiosity: 88, boredom: 71, socialNeed: 76 })
    assert.equal(inputs.emotion, 'curious')
    assert.equal(inputs.interactionMode, 'none')
    assert.equal(inputs.hourOfDay, 3)
    assert.equal(inputs.userReturned, true)
    assert.deepEqual(inputs.personality, {
      playfulness: 0.9,
      affection: 0.2,
      independence: 0.6,
      nightOwl: 0.8,
    })
  })

  it('情绪强度默认 0.5，越界被夹到 0–1，非法值退化为 0', () => {
    const base = { simTimeMs: 0, state: baseState, interactionMode: 'none' as const, hourOfDay: 0, userReturned: false }
    assert.equal(deriveBehaviorInputs(base).emotionIntensity, 0.5)
    assert.equal(deriveBehaviorInputs({ ...base, emotionIntensity: 2 }).emotionIntensity, 1)
    assert.equal(deriveBehaviorInputs({ ...base, emotionIntensity: -1 }).emotionIntensity, 0)
    assert.equal(deriveBehaviorInputs({ ...base, emotionIntensity: Number.NaN }).emotionIntensity, 0)
  })

  it('小时被归一化到 0–23（负值与越界值都要确定）', () => {
    const base = { simTimeMs: 0, state: baseState, interactionMode: 'none' as const, userReturned: false }
    assert.equal(deriveBehaviorInputs({ ...base, hourOfDay: 24 }).hourOfDay, 0)
    assert.equal(deriveBehaviorInputs({ ...base, hourOfDay: 25 }).hourOfDay, 1)
    assert.equal(deriveBehaviorInputs({ ...base, hourOfDay: -1 }).hourOfDay, 23)
    assert.equal(deriveBehaviorInputs({ ...base, hourOfDay: 12.9 }).hourOfDay, 12)
    assert.equal(deriveBehaviorInputs({ ...base, hourOfDay: Number.NaN }).hourOfDay, 0)
  })

  it('交互模式原样透传（用户操作优先由 BehaviorEngine 判定，不在这里过滤）', () => {
    for (const mode of ['none', 'dragged', 'talking', 'chat-input'] as const) {
      const inputs = deriveBehaviorInputs({
        simTimeMs: 0,
        state: baseState,
        interactionMode: mode,
        hourOfDay: 9,
        userReturned: false,
      })
      assert.equal(inputs.interactionMode, mode)
    }
  })

  it('同样的输入产生同样的输出（可回放）', () => {
    const args = { simTimeMs: 5000, state: baseState, interactionMode: 'none' as const, hourOfDay: 9, userReturned: false }
    assert.deepEqual(deriveBehaviorInputs(args), deriveBehaviorInputs(args))
  })

  it('localHourOf 与本地时间一致', () => {
    const epoch = new Date(2026, 11, 13, 7, 30, 0).getTime()
    assert.equal(localHourOf(epoch), 7)
  })
})
