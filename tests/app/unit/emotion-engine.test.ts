// EmotionEngine 确定性单元测试（SPEC 11.1 / v1_1.md Phase 4）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  EMOTION_TYPES,
  EmotionEngine,
  isEmotionType,
} from '../../../electron/main/services/emotion/emotion-engine.js'
import { DEFAULT_PERSONALITY } from '../../../electron/main/state/state-manager.js'

const TRAITS = DEFAULT_PERSONALITY.traits
const CALM_NEEDS = { energy: 65, curiosity: 40, boredom: 35, socialNeed: 35 }

describe('EmotionEngine 基础与离散事件', () => {
  it('初始情绪为 neutral 且强度为 0，枚举守卫覆盖全部 8 种情绪', () => {
    const engine = new EmotionEngine()
    assert.equal(engine.emotion, 'neutral')
    assert.equal(engine.intensity, 0)
    assert.equal(EMOTION_TYPES.length, 8)
    for (const emotion of EMOTION_TYPES) assert.equal(isEmotionType(emotion), true)
    assert.equal(isEmotionType('bored'), false)
    assert.equal(isEmotionType(null), false)
  })

  it('不同互动部位与亲密度触发不同情绪（不依赖或改写 BehaviorState）', () => {
    const engine = new EmotionEngine()
    const headHigh = engine.applyEvent({ kind: 'poke-head', simTimeMs: 1_000, bond: 70, traits: TRAITS })
    assert.equal(headHigh.emotion, 'happy')
    assert.equal(headHigh.changed, true)
    assert.ok(headHigh.intensity > 0.5)

    const headLow = engine.applyEvent({ kind: 'poke-head', simTimeMs: 2_000, bond: 20, traits: TRAITS })
    assert.equal(headLow.emotion, 'shy')

    const fin = engine.applyEvent({ kind: 'poke-fin', simTimeMs: 3_000, bond: 60, traits: TRAITS })
    assert.equal(fin.emotion, 'excited')

    const rough = engine.applyEvent({ kind: 'rough-drag', simTimeMs: 4_000, bond: 60, traits: TRAITS })
    assert.equal(rough.emotion, 'angry')
  })

  it('短时间连续戳触发 rapid-poke：高亲密害羞、低亲密生气', () => {
    const lowBond = new EmotionEngine()
    for (let i = 0; i < 4; i += 1) {
      lowBond.applyEvent({ kind: 'poke-body', simTimeMs: 1_000 + i * 1_000, bond: 30, traits: TRAITS })
    }
    assert.equal(lowBond.emotion, 'angry')
    assert.equal(lowBond.snapshot.reason, 'rapid-poke')

    const highBond = new EmotionEngine()
    for (let i = 0; i < 4; i += 1) {
      highBond.applyEvent({ kind: 'poke-body', simTimeMs: 1_000 + i * 1_000, bond: 80, traits: TRAITS })
    }
    assert.equal(highBond.emotion, 'shy')
    assert.equal(highBond.snapshot.reason, 'rapid-poke')
  })
})

describe('EmotionEngine 衰减、需求压力与快照', () => {
  it('情绪按半衰期自然衰减并最终回归 neutral（防止情绪锁死）', () => {
    const engine = new EmotionEngine()
    engine.applyEvent({ kind: 'play-burst', simTimeMs: 0, bond: 50, traits: TRAITS })
    assert.equal(engine.emotion, 'excited')
    const startIntensity = engine.intensity

    // 经过一个半衰期（excited=45s）强度约减半。
    const mid = engine.step({
      needs: CALM_NEEDS,
      bond: 50,
      traits: TRAITS,
      simTimeMs: 45_000,
      deltaMs: 45_000,
    })
    assert.equal(mid.emotion, 'excited')
    assert.ok(Math.abs(mid.intensity - startIntensity * 0.5) < 0.02)

    // 继续经过足够时间，强度跌破 neutralThreshold 后回归 neutral。
    const end = engine.step({
      needs: CALM_NEEDS,
      bond: 50,
      traits: TRAITS,
      simTimeMs: 300_000,
      deltaMs: 255_000,
    })
    assert.equal(end.emotion, 'neutral')
    assert.equal(end.intensity, 0)
    assert.equal(end.reason, 'decay-neutral')
  })

  it('背景需求可单向推导 sleepy / curious / sad，且最短保持期间不闪烁', () => {
    const engine = new EmotionEngine()
    const curious = engine.step({
      needs: { energy: 70, curiosity: 85, boredom: 30, socialNeed: 30 },
      bond: 50,
      traits: TRAITS,
      simTimeMs: 10_000,
      deltaMs: 1_000,
    })
    assert.equal(curious.emotion, 'curious')

    // 最短保持（6s）内，非紧急 sad 不应立刻打断 curious。
    const held = engine.step({
      needs: { energy: 70, curiosity: 40, boredom: 30, socialNeed: 92 },
      bond: 50,
      traits: TRAITS,
      simTimeMs: 12_000,
      deltaMs: 2_000,
    })
    assert.equal(held.emotion, 'curious')

    // 精力极低（<=12）属紧急需求，立即进入 sleepy。
    const urgent = engine.step({
      needs: { energy: 8, curiosity: 40, boredom: 30, socialNeed: 30 },
      bond: 50,
      traits: TRAITS,
      simTimeMs: 13_000,
      deltaMs: 1_000,
    })
    assert.equal(urgent.emotion, 'sleepy')
    assert.equal(urgent.reason, 'need-sleepy')
  })

  it('非法输入安全保持上次状态；toSnapshot / fromSnapshot 往返等价且损坏快照抛错', () => {
    const engine = new EmotionEngine()
    engine.applyEvent({ kind: 'chat-message', simTimeMs: 5_000, bond: 60, traits: TRAITS })
    const before = engine.snapshot
    assert.equal(engine.step({ needs: CALM_NEEDS, bond: 60, traits: TRAITS, simTimeMs: Number.NaN, deltaMs: 1_000 }), before)
    assert.equal(engine.applyEvent({ kind: 'unknown' as never, simTimeMs: 6_000 }).reason, 'invalid-input')

    const snap = engine.toSnapshot()
    const restored = EmotionEngine.fromSnapshot(snap)
    assert.deepEqual(restored.toSnapshot(), snap)
    assert.throws(() => EmotionEngine.fromSnapshot({ ...snap, v: 2 as never }), /emotion-snapshot-invalid/)
    assert.throws(() => EmotionEngine.fromSnapshot({ ...snap, intensity: 1.5 }), /emotion-snapshot-intensity-invalid/)
  })
})
