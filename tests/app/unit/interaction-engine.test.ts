// InteractionEngine 单元测试（SPEC 12.2 / 13.1–13.3）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  InteractionEngine,
  isInQuietHours,
} from '../../../electron/main/services/interaction/interaction-engine.js'

describe('InteractionEngine 三档模式、防打扰与全屏优先', () => {
  it('安静模式与防打扰时段均严格拦截主动气泡，全屏隐藏立即清空现有气泡', () => {
    const engine = new InteractionEngine({ mode: 'quiet' }, () => 0)
    assert.equal(
      engine.tryProactive({ trigger: 'user-return', nowMs: 1_000, hourOfDay: 14, allowsVisible: true }),
      null,
    )

    engine.setMode('normal')
    engine.setQuietHours({ enabled: true, startHour: 23, endHour: 7 })
    assert.equal(isInQuietHours(0, engine.quietHours), true)
    assert.equal(isInQuietHours(14, engine.quietHours), false)
    assert.equal(
      engine.tryProactive({ trigger: 'user-return', nowMs: 1_000, hourOfDay: 2, allowsVisible: true }),
      null,
    )

    // 非防打扰时段允许弹出主动气泡；全屏隐藏（allowsVisible=false）立刻清空。
    const shown = engine.tryProactive({ trigger: 'user-return', nowMs: 1_000, hourOfDay: 14, allowsVisible: true })
    assert.ok(shown !== null && shown.proactive === true)
    assert.equal(engine.tick(1_500, false), null)
    assert.equal(engine.currentBubble, null)
  })

  it('活泼模式冷却更短，主动冷却与台词去重同时生效', () => {
    const engine = new InteractionEngine({ mode: 'lively' }, () => 0)
    const first = engine.tryProactive({ trigger: 'cursor-near', nowMs: 10_000, hourOfDay: 15, allowsVisible: true })
    assert.ok(first !== null)

    // 冷却期内（<20s）拦截。
    const blocked = engine.tryProactive({ trigger: 'cursor-near', nowMs: 20_000, hourOfDay: 15, allowsVisible: true })
    assert.equal(blocked, null)

    // 冷却期后弹出且台词与上一条不重复。
    const second = engine.tryProactive({ trigger: 'cursor-near', nowMs: 31_000, hourOfDay: 15, allowsVisible: true })
    assert.ok(second !== null)
    assert.notEqual(second.text, first.text)
  })
})

describe('InteractionEngine 气泡生命周期、口型包络与用户打断', () => {
  it('直接回复在安静模式也可显示，产出 mouthOpen，可自动消失或被用户立即打断', () => {
    const engine = new InteractionEngine({ mode: 'quiet', bubbleDurationMs: 4_000 })
    const bubble = engine.speakDirect('你好大肥鱼', 1_000)
    assert.ok(bubble !== null)
    assert.equal(bubble.proactive, false)

    const mid = engine.tick(2_000, true)
    assert.ok(mid !== null && mid.progress > 0 && mid.mouthOpen > 0)

    const snap = engine.toBubbleSnapshot({ x: 160, y: 200 })
    assert.deepEqual(snap?.anchor, { x: 160, y: 104 })

    assert.equal(engine.interrupt(), true)
    assert.equal(engine.currentBubble, null)
    assert.equal(engine.interrupt(), false)

    // 自动消失
    engine.speakDirect('马上消失', 10_000, 2_000)
    assert.equal(engine.tick(12_000, true), null)
  })

  it('拖拽抓起/轻放/粗暴甩动与分时段问候均产出贴合语境的气泡且遵守安静模式', () => {
    const engine = new InteractionEngine({ mode: 'normal' }, () => 0)
    const pickup = engine.onDragStart('neutral', 1_000)
    assert.ok(pickup !== null && pickup.text.length > 0)
    const gentle = engine.onDragEnd(false, 'happy', 2_000)
    const rough = engine.onDragEnd(true, 'angry', 3_000)
    assert.ok(gentle !== null && rough !== null)
    assert.notEqual(gentle.text, rough.text)

    const morning = engine.tryProactive({ trigger: 'time-greeting', nowMs: 10_000, hourOfDay: 8, allowsVisible: true })
    const lateNight = engine.tryProactive({ trigger: 'time-greeting', nowMs: 40_000, hourOfDay: 23, allowsVisible: true })
    assert.ok(morning !== null && lateNight !== null)
    assert.notEqual(morning.text, lateNight.text)

    engine.setMode('quiet')
    assert.equal(engine.onDragStart('neutral', 50_000), null)
    assert.equal(engine.onDragEnd(false, 'neutral', 51_000), null)
  })
})
