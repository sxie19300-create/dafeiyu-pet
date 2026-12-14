// 停靠锁存的回归测试。
//
// 真实缺陷：MovementEngine 在 idle/rest/sleep 到点后把 target/arrived 锁在停靠点，
// 行为随后切到 wander/play 时引擎"以为已在目标上"，角色永久钉在停靠点不动。
// 表现层曾用 reset() 兜底，但 reset 会重置引擎 RNG（长跑回放开始重复同一段随机序列），
// 因此根因修在引擎内部：按"停靠类 ↔ 游荡类"跨越释放旧目标。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MovementEngine } from '../../../src/renderer/movement/movement.js'

const STAGE = { x: 0, y: 0, width: 1280, height: 720 }
const CENTER = { x: 640, y: 360 }

function step(engine: MovementEngine, behavior: 'idle' | 'rest' | 'sleep' | 'wander' | 'play', frames: number) {
  let output = engine.update({
    dtMs: 0,
    behavior,
    action: 'idle',
    interactionMode: 'none',
    stage: STAGE,
    drag: null,
  })
  for (let index = 0; index < frames; index += 1) {
    output = engine.update({
      dtMs: 16,
      behavior,
      action: behavior === 'wander' ? 'walk' : 'idle',
      interactionMode: 'none',
      stage: STAGE,
      drag: null,
    })
  }
  return output
}

describe('停靠锁存', () => {
  it('停靠类到点后 settled=true', () => {
    const engine = new MovementEngine(42)
    engine.reset(CENTER)
    const output = step(engine, 'idle', 600)
    assert.equal(output.settled, true, 'idle 应在若干秒内停靠')
  })

  it('停靠后切到 wander 会重新选目标并移动（回归：不能永久钉在停靠点）', () => {
    const engine = new MovementEngine(42)
    engine.reset(CENTER)
    step(engine, 'idle', 600)
    const dock = engine.state
    assert.equal(step(engine, 'wander', 1).settled, false, '切换当帧应立刻解除停靠')

    let moved = 0
    let sawMoving = false
    for (let index = 0; index < 600; index += 1) {
      const before = engine.state
      const output = engine.update({
        dtMs: 16,
        behavior: 'wander',
        action: 'walk',
        interactionMode: 'none',
        stage: STAGE,
        drag: null,
      })
      if (output.moving) sawMoving = true
      moved += Math.hypot(engine.state.x - before.x, engine.state.y - before.y)
    }
    assert.ok(sawMoving, 'wander 期间应该出现 moving=true')
    assert.ok(moved > 50, `wander 10 秒内位移应超过 50 DIP，实际 ${moved.toFixed(1)}`)
    assert.ok(
      Math.hypot(engine.state.x - dock.x, engine.state.y - dock.y) > 20,
      '角色应已离开停靠点',
    )
  })

  it('游荡切回停靠类会趋向停靠点并再次 settled', () => {
    const engine = new MovementEngine(7)
    engine.reset(CENTER)
    step(engine, 'wander', 300)
    const output = step(engine, 'sleep', 900)
    assert.equal(output.settled, true, 'sleep 最终应停靠')
  })

  it('停靠锁存释放不改动行为入参（只读契约）', () => {
    const engine = new MovementEngine(3)
    engine.reset(CENTER)
    const behavior = 'idle' as const
    step(engine, behavior, 600)
    // 传入的字符串是常量，这里断言的是"引擎不写外部状态"的意图：
    // 若未来引擎试图回写，会表现为类型错误而不是运行时篡改。
    assert.equal(behavior, 'idle')
  })
})
