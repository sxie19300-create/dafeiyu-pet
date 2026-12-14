// RelationshipEngine 确定性单元测试（SPEC 2.2-3 / 8.2 / v1_1.md Phase 4）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  RelationshipEngine,
  bondTierFor,
} from '../../../electron/main/services/relationship/relationship-engine.js'
import { DEFAULT_PERSONALITY } from '../../../electron/main/state/state-manager.js'

const TRAITS = DEFAULT_PERSONALITY.traits

describe('RelationshipEngine 亲密度分层与离散事件', () => {
  it('默认初值 50（friend），五档分层连续覆盖 0–100', () => {
    const engine = new RelationshipEngine()
    assert.equal(engine.bond, 50)
    assert.equal(engine.tier, 'friend')
    assert.equal(bondTierFor(0), 'stranger')
    assert.equal(bondTierFor(19.9), 'stranger')
    assert.equal(bondTierFor(20), 'acquaintance')
    assert.equal(bondTierFor(40), 'friend')
    assert.equal(bondTierFor(60), 'close')
    assert.equal(bondTierFor(80), 'soulmate')
    assert.equal(bondTierFor(100), 'soulmate')
  })

  it('正向互动提升 bond，粗暴拖拽降低 bond，并受人格特质单向调节', () => {
    const affectionate = new RelationshipEngine({ initialBond: 50 })
    const reserved = new RelationshipEngine({ initialBond: 50 })
    affectionate.applyEvent({
      kind: 'poke-head',
      simTimeMs: 10_000,
      traits: { ...TRAITS, affection: 1 },
    })
    reserved.applyEvent({
      kind: 'poke-head',
      simTimeMs: 10_000,
      traits: { ...TRAITS, affection: 0 },
    })
    assert.ok(affectionate.bond > reserved.bond)
    assert.ok(reserved.bond > 50)

    const beforeRough = affectionate.bond
    affectionate.applyEvent({ kind: 'rough-drag', simTimeMs: 20_000, traits: TRAITS })
    assert.ok(affectionate.bond < beforeRough)
  })

  it('冷却与每小时正向涨幅上限生效（防连点刷满），且不越界', () => {
    const engine = new RelationshipEngine({ initialBond: 50, maxPositiveGainPerHour: 3 })
    const first = engine.applyEvent({ kind: 'poke-head', simTimeMs: 10_000, traits: TRAITS })
    assert.equal(first.reason, 'poke-head')

    // 冷却期（6s）内连点被拦截。
    const blocked = engine.applyEvent({ kind: 'poke-head', simTimeMs: 11_000, traits: TRAITS })
    assert.equal(blocked.reason, 'cooldown')
    assert.equal(blocked.bond, first.bond)

    // 间隔超过冷却但同一模拟小时内多次互动，最终触发 hourly-cap。
    let hitCap = false
    for (let i = 1; i <= 10; i += 1) {
      const snap = engine.applyEvent({
        kind: 'chat-message',
        simTimeMs: 10_000 + i * 20_000,
        traits: TRAITS,
      })
      if (snap.reason === 'hourly-cap') {
        hitCap = true
        break
      }
    }
    assert.equal(hitCap, true)
    assert.ok(engine.bond <= 53.001)
  })
})

describe('RelationshipEngine 长期忽视衰减与快照', () => {
  it('宽限期内无衰减；超出宽限期后缓慢衰减，且永不低于 neglectFloor', () => {
    const engine = new RelationshipEngine({
      initialBond: 50,
      neglectGraceMs: 3_600_000,
      neglectDecayPerHour: 2,
      neglectFloor: 25,
    })

    // 宽限期内：1 小时内保持 50。
    const within = engine.step({ simTimeMs: 3_600_000, deltaMs: 3_600_000, traits: TRAITS })
    assert.equal(within.bond, 50)
    assert.equal(within.reason, 'hold')

    // 超出宽限期后开始缓慢衰减。
    const decayed = engine.step({ simTimeMs: 7_200_000, deltaMs: 3_600_000, traits: TRAITS })
    assert.ok(decayed.bond < 50)
    assert.equal(decayed.reason, 'neglect-decay')

    // 跑很久也绝不跌破 neglectFloor。
    let t = 7_200_000
    for (let i = 0; i < 40; i += 1) {
      t += 3_600_000
      engine.step({ simTimeMs: t, deltaMs: 3_600_000, traits: TRAITS })
    }
    assert.equal(engine.bond, 25)
  })

  it('bounds 硬夹在 0–100，非法输入不破坏状态，快照往返一致', () => {
    const high = new RelationshipEngine({ initialBond: 99.5 })
    high.applyEvent({ kind: 'chat-message', simTimeMs: 10_000, traits: TRAITS })
    assert.equal(high.bond, 100)

    const low = new RelationshipEngine({ initialBond: 0.5 })
    low.applyEvent({ kind: 'rough-drag', simTimeMs: 10_000, traits: TRAITS })
    assert.equal(low.bond, 0)

    const before = high.snapshot
    assert.equal(high.applyEvent({ kind: 'invalid' as never, simTimeMs: 12_000 }).reason, 'invalid-input')
    assert.equal(high.step({ simTimeMs: 13_000, deltaMs: Number.NaN }), before)

    const snap = high.toSnapshot()
    const restored = RelationshipEngine.fromSnapshot(snap)
    assert.deepEqual(restored.toSnapshot(), snap)
    assert.throws(() => RelationshipEngine.fromSnapshot({ ...snap, v: 2 as never }), /relationship-snapshot-invalid/)
    assert.throws(() => RelationshipEngine.fromSnapshot({ ...snap, bond: 120 }), /bond-out-of-range/)
  })
})
