// 拖拽收尾回归：mouseup 最终坐标同步（不伪造采样）与取消拖拽不继承惯性。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MovementEngine, type MovementInput } from '../../../src/renderer/movement/movement.js'

const STAGE = { x: 0, y: 0, width: 1000, height: 800 } as const

function frame(overrides: Partial<MovementInput> = {}): MovementInput {
  return {
    dtMs: 16,
    behavior: 'wander',
    action: 'walk',
    interactionMode: 'none',
    stage: STAGE,
    drag: null,
    ...overrides,
  }
}

describe('拖拽收尾最终位置同步（mouseup 与最后一次 mousemove 不同）', () => {
  it('syncDragPosition 更新引擎位置但不追加采样：抛出方向仍由真实拖拽采样决定', () => {
    const engine = new MovementEngine(7)
    engine.reset({ x: 100, y: 100 })
    engine.update(frame())
    engine.beginDrag({ x: 100, y: 100 })
    engine.updateDrag({ x: 120, y: 100 }, 1000)
    engine.updateDrag({ x: 140, y: 100 }, 1020)
    // 松手点比最后一次 mousemove 回退 10 DIP：若错误地追加为采样，速度会反向。
    engine.syncDragPosition({ x: 130, y: 400 })
    assert.equal(engine.state.x, 130)
    assert.equal(engine.state.y, 400)
    engine.endDrag(1030)
    assert.equal(engine.state.x, 130)
    assert.equal(engine.state.y, 400)
    assert.ok(engine.state.vx > 0, '抛出方向应保持拖拽期间向右的速度，而不是被最终点伪造为向左')
    assert.equal(engine.state.vy, 0)
    assert.equal(engine.isFreeFlight, true)
  })

  it('syncDragPosition 不伪造新鲜采样：停住超过 150ms 后最终点变化仍不抛出', () => {
    const engine = new MovementEngine(8)
    engine.reset({ x: 100, y: 100 })
    engine.update(frame())
    engine.beginDrag({ x: 100, y: 100 })
    engine.updateDrag({ x: 120, y: 100 }, 1000)
    engine.updateDrag({ x: 140, y: 100 }, 1020)
    engine.syncDragPosition({ x: 220, y: 300 })
    engine.endDrag(1200)
    assert.equal(engine.state.x, 220)
    assert.equal(engine.state.y, 300)
    assert.equal(engine.state.vx, 0)
    assert.equal(engine.state.vy, 0)
    assert.equal(engine.isFreeFlight, false)
  })

  it('取消拖拽：endDrag 后 hold 清零速度与自由滑行，后续帧不再惯性滑行', () => {
    const engine = new MovementEngine(9)
    engine.reset({ x: 100, y: 100 })
    engine.update(frame())
    engine.beginDrag({ x: 100, y: 100 })
    engine.updateDrag({ x: 120, y: 100 }, 1000)
    engine.updateDrag({ x: 140, y: 100 }, 1020)
    engine.endDrag(1030)
    assert.equal(engine.isFreeFlight, true)
    engine.hold()
    assert.equal(engine.isFreeFlight, false)
    assert.equal(engine.state.vx, 0)
    assert.equal(engine.state.vy, 0)
    const before = { x: engine.state.x, y: engine.state.y }
    for (let i = 0; i < 20; i += 1) engine.update(frame({ dtMs: 16, hold: true }))
    assert.equal(engine.state.x, before.x)
    assert.equal(engine.state.y, before.y)
  })
})
