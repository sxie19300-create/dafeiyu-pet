// 第一阶段：表演计划基础设施单测（落地载荷、冻结移动、自由滑行完成与三档时长）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BehaviorState, CharacterAction, InteractionMode } from '../../../src/shared/contracts.js'
import { DROP_SEVERITIES, TUMBLE_DURATION_MS, isDropSeverity, tumbleDurationMs } from '../../../src/shared/performance.js'
import { isRendererInteraction } from '../../../electron/main/ipc/app-validators.js'
import { MovementEngine, RELEASE_STALE_MS, type MovementInput } from '../../../src/renderer/movement/movement.js'
import { resolveDrop } from '../../../src/renderer/movement/landing.js'

const STAGE = { x: 0, y: 0, width: 320, height: 336 } as const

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

describe('landed 事件载荷校验', () => {
  it('接受三档严重度与两个方向', () => {
    for (const severity of DROP_SEVERITIES) {
      for (const direction of [-1, 1]) {
        assert.equal(isRendererInteraction({ kind: 'landed', generation: 1, severity, direction }), true)
      }
    }
  })

  it('拒绝非法严重度、零方向、额外字段与缺失字段', () => {
    assert.equal(isRendererInteraction({ kind: 'landed', generation: 1, severity: 'none', direction: 1 }), false)
    assert.equal(isRendererInteraction({ kind: 'landed', generation: 1, severity: 'tumble', direction: 0 }), false)
    assert.equal(isRendererInteraction({ kind: 'landed', generation: 1, severity: 'tumble', direction: '1' }), false)
    assert.equal(isRendererInteraction({ kind: 'landed', generation: 1, severity: 'tumble', direction: 1, x: 0 }), false)
    assert.equal(isRendererInteraction({ kind: 'landed', generation: 1, severity: 'tumble' }), false)
    assert.equal(isRendererInteraction({ kind: 'landed', generation: -1, severity: 'soft', direction: 1 }), false)
  })
})

describe('表演时长与严重度', () => {
  it('三档时长固定且有限，非法值回退到 soft', () => {
    assert.deepEqual(TUMBLE_DURATION_MS, { soft: 420, stagger: 760, tumble: 1_700 })
    assert.equal(tumbleDurationMs('soft'), 420)
    assert.equal(tumbleDurationMs('stagger'), 760)
    assert.equal(tumbleDurationMs('tumble'), 1_700)
    assert.equal(tumbleDurationMs('unknown' as never), 420)
    assert.equal(isDropSeverity('soft'), true)
    assert.equal(isDropSeverity('none'), false)
    assert.equal(isDropSeverity(null), false)
  })
})

describe('MovementEngine 表演冻结', () => {
  it('hold 立即清速度并保持位置，之后能恢复自主运动', () => {
    const engine = new MovementEngine(7)
    engine.reset({ x: 160, y: 168 })
    const behavior: BehaviorState = 'wander'
    const action: CharacterAction = 'walk'
    const interactionMode: InteractionMode = 'none'
    // 先正常走几步积累速度。
    let moved = engine.state
    for (let index = 0; index < 20; index += 1) {
      moved = engine.update(frame({ dtMs: 30, behavior, action, interactionMode })).state
    }
    const beforeX = moved.x
    const beforeY = moved.y

    const held = engine.update(frame({ dtMs: 30, behavior, action, interactionMode, hold: true }))
    assert.equal(held.state.x, beforeX)
    assert.equal(held.state.y, beforeY)
    assert.equal(held.state.vx, 0)
    assert.equal(held.state.vy, 0)
    assert.equal(held.moving, false)
    assert.equal(held.settled, false)

    for (let index = 0; index < 30; index += 1) {
      const output = engine.update(frame({ dtMs: 30, behavior, action, interactionMode, hold: true }))
      assert.equal(output.state.x, beforeX)
      assert.equal(output.state.y, beforeY)
      assert.equal(output.moving, false)
    }

    let resumed = false
    for (let index = 0; index < 60; index += 1) {
      const output = engine.update(frame({ dtMs: 30, behavior, action, interactionMode }))
      if (Math.hypot(output.state.x - beforeX, output.state.y - beforeY) > 1) {
        resumed = true
        break
      }
    }
    assert.equal(resumed, true, '解除 hold 后应恢复自主运动')
  })

  it('hold 不修改行为/动作输入，也不伪造成 talking 冻结', () => {
    const engine = new MovementEngine(3)
    engine.reset({ x: 160, y: 168 })
    const input = frame({ dtMs: 16, hold: true })
    const output = engine.update(input)
    assert.equal(input.behavior, 'wander')
    assert.equal(input.action, 'walk')
    assert.equal(input.interactionMode, 'none')
    assert.equal(output.moving, false)
  })
})

describe('MovementEngine 自由滑行可观测性', () => {
  it('甩出后 isFreeFlight 为 true，衰减停稳后变回 false', () => {
    const engine = new MovementEngine(11)
    engine.reset({ x: 160, y: 168 })
    engine.update(frame())
    engine.beginDrag({ x: 160, y: 168 })
    let pointerX = 160
    for (let index = 1; index <= 10; index += 1) {
      pointerX += 8
      engine.updateDrag({ x: pointerX, y: 168 }, 1000 + index * 16)
    }
    assert.equal(engine.isFreeFlight, false, '拖动过程中不应被当成自由滑行')
    engine.endDrag(1000 + 10 * 16)
    assert.ok(Math.hypot(engine.state.vx, engine.state.vy) > 24)
    assert.equal(engine.isFreeFlight, true)
    let landedAfter = -1
    for (let index = 0; index < 1000; index += 1) {
      engine.update(frame({ dtMs: 10, behavior: 'rest', action: 'stretch' }))
      if (!engine.isFreeFlight) {
        landedAfter = index
        break
      }
    }
    assert.ok(landedAfter >= 0, '自由滑行应在有限时间内结束')
  })

  it('无初速的原地松手不进入自由滑行', () => {
    const engine = new MovementEngine(2)
    engine.reset({ x: 160, y: 168 })
    engine.update(frame())
    engine.beginDrag({ x: 160, y: 168 })
    engine.endDrag(2000)
    assert.equal(engine.isFreeFlight, false)
  })
})

describe('MovementEngine 松手速度新鲜度（F2：停住再松手不抛出）', () => {
  /** 建立一次确定性的快速拖动：10 个采样、每 16ms 右移 8 DIP，最后采样在 lastAt。 */
  function draggedMoving(seed: number): { engine: MovementEngine; lastAt: number } {
    const engine = new MovementEngine(seed)
    engine.reset({ x: 160, y: 168 })
    engine.update(frame({ dtMs: 16 }))
    engine.beginDrag({ x: 160, y: 168 })
    let lastAt = 1000
    for (let index = 1; index <= 10; index += 1) {
      lastAt = 1000 + index * 16
      engine.updateDrag({ x: 160 + index * 8, y: 168 }, lastAt)
    }
    return { engine, lastAt }
  }

  it('阈值与常量：RELEASE_STALE_MS = 150', () => {
    assert.equal(RELEASE_STALE_MS, 150)
  })

  it('停住 0 / 149 / 150ms 内松手：仍按最近采样估算抛出速度并进入自由滑行', () => {
    for (const holdMs of [0, 149, 150]) {
      const { engine, lastAt } = draggedMoving(1)
      const lastSampleSpeed = 8 / 0.016 // 500 DIP/s（窗口内平均）
      assert.ok(lastSampleSpeed > 24)
      engine.endDrag(lastAt + holdMs)
      const speed = Math.hypot(engine.state.vx, engine.state.vy)
      assert.ok(speed > 24, `停住 ${holdMs}ms 松手应保有抛出速度，实际 ${speed}`)
      assert.ok(speed <= 500 + 1e-6, `抛出速度不应超过拖动速度估算，实际 ${speed}`)
      assert.equal(engine.isFreeFlight, true, `停住 ${holdMs}ms 松手应进入自由滑行`)
      assert.ok(engine.state.vx > 0, '向右拖动 → 向右抛出')
      assert.equal(engine.state.vy, 0)
    }
  })

  it('停住 151 / 250 / 310ms 后松手：抛出速度必须为 0，不进入自由滑行', () => {
    for (const holdMs of [151, 250, 310]) {
      const { engine, lastAt } = draggedMoving(2)
      engine.endDrag(lastAt + holdMs)
      assert.equal(engine.state.vx, 0, `停住 ${holdMs}ms 后松手 vx 应为 0`)
      assert.equal(engine.state.vy, 0, `停住 ${holdMs}ms 后松手 vy 应为 0`)
      assert.equal(engine.isFreeFlight, false, `停住 ${holdMs}ms 后松手不应进入自由滑行`)
      // 之后按普通输入推进若干帧也不会凭空滑行。
      const x = engine.state.x
      const out = engine.update(frame({ dtMs: 16, hold: true }))
      assert.equal(out.state.x, x)
      assert.equal(out.state.vx, 0)
      assert.equal(out.moving, false)
    }
  })

  it('采样不足或时钟不可用：抛出速度为 0', () => {
    const single = new MovementEngine(3)
    single.reset({ x: 160, y: 168 })
    single.update(frame({ dtMs: 16 }))
    single.beginDrag({ x: 160, y: 168 })
    single.updateDrag({ x: 180, y: 168 }, 1000)
    single.endDrag(1010) // 只有 1 个采样
    assert.equal(single.state.vx, 0)
    assert.equal(single.state.vy, 0)
    assert.equal(single.isFreeFlight, false)

    const { engine, lastAt } = draggedMoving(4)
    engine.endDrag(Number.NaN) // 时钟不可用，无法验证新鲜度 → 视为陈旧
    assert.equal(engine.state.vx, 0)
    assert.equal(engine.state.vy, 0)
    assert.equal(engine.isFreeFlight, false)
    assert.ok(lastAt > 0)
  })
})

describe('resolveDrop：松手→停稳的实际下坠（F1）', () => {
  const release = {
    movedDip: 0,
    releaseSpeedDipPerSec: 0,
    direction: 1 as const,
    releaseY: 300,
  }

  it('原地松手 dropDip=0：慢慢向下拖 90 DIP 只按 movedDip 得 stagger，不误判完整摔跤', () => {
    // 旧实现用"松手瞬间的累计纵移"当 dropDip（90）→ 误判 tumble；现在 stopY === releaseY → 0。
    const inPlace = resolveDrop({ movedDip: 90, releaseSpeedDipPerSec: 0, direction: 1, releaseY: 300 }, 300)
    assert.equal(inPlace.dropDip, 0)
    assert.equal(inPlace.severity, 'stagger')
    assert.equal(inPlace.direction, 1)
    // 慢拖向上 90 DIP 原地松手：movedDip 同样得 stagger，不因方向不同漂移。
    const upAndRelease = resolveDrop({ movedDip: 90, releaseSpeedDipPerSec: 0, direction: -1, releaseY: 210 }, 210)
    assert.equal(upAndRelease.dropDip, 0)
    assert.equal(upAndRelease.severity, 'stagger')
    assert.equal(upAndRelease.direction, -1)
    // 微小移动（<14 DIP 本就不报 landed，这里只验证档位）原地松手仍是 soft。
    assert.equal(resolveDrop({ movedDip: 5, releaseSpeedDipPerSec: 0, direction: 1, releaseY: 300 }, 300).severity, 'soft')
  })

  it('向上提再放下：只有松手后真正向下位移才计入 dropDip', () => {
    // 先向上提（累计 movedDip=260），松手时 y=200，自由滑行下坠到 y=290 → dropDip=90 → tumble。
    const dropped = resolveDrop(
      { movedDip: 260, releaseSpeedDipPerSec: 0, direction: -1, releaseY: 200 },
      290,
    )
    assert.equal(dropped.dropDip, 90)
    assert.equal(dropped.severity, 'tumble')
    assert.equal(dropped.direction, -1)
    // 松手后还继续向上（stopY < releaseY）：下坠按 0，不产生负值。
    const rising = resolveDrop({ movedDip: 10, releaseSpeedDipPerSec: 0, direction: 1, releaseY: 300 }, 250)
    assert.equal(rising.dropDip, 0)
    assert.equal(rising.severity, 'soft')
    // 松手后下坠 28 → stagger；下坠 27.999 → soft。
    assert.equal(resolveDrop(release, 328).severity, 'stagger')
    assert.equal(resolveDrop(release, 328).dropDip, 28)
    assert.equal(resolveDrop(release, 327.999).severity, 'soft')
  })

  it('档位边界与组合通道：完整 tumble 来自高速抛出、松手后真实下坠或两者组合', () => {
    // 高速抛出（>=420）：即使松手后没有向下位移也 tumble。
    const fast = resolveDrop({ movedDip: 80, releaseSpeedDipPerSec: 420, direction: 1, releaseY: 300 }, 300)
    assert.equal(fast.severity, 'tumble')
    assert.equal(fast.dropDip, 0)
    // 速度 110–419.999 且无下坠 → stagger。
    assert.equal(resolveDrop({ ...release, releaseSpeedDipPerSec: 110 }, 300).severity, 'stagger')
    assert.equal(resolveDrop({ ...release, releaseSpeedDipPerSec: 419.999 }, 300).severity, 'stagger')
    // 实际下坠 90 → tumble；89.999 → stagger。
    assert.equal(resolveDrop(release, 390).severity, 'tumble')
    assert.equal(resolveDrop(release, 389.999).severity, 'stagger')
    // 组合：速度 >=200 且实际下坠 >=36 → tumble；任一差一点只到 stagger。
    assert.equal(resolveDrop({ ...release, releaseSpeedDipPerSec: 200 }, 336).severity, 'tumble')
    assert.equal(resolveDrop({ ...release, releaseSpeedDipPerSec: 199.999 }, 336).severity, 'stagger')
    assert.equal(resolveDrop({ ...release, releaseSpeedDipPerSec: 200 }, 335.999).severity, 'stagger')
  })

  it('坏值清洗：releaseY/stopY 非有限 → dropDip 0；非法方向回退 1；速度/位移坏值不进高档', () => {
    assert.equal(resolveDrop({ ...release, releaseY: Number.NaN }, 500).dropDip, 0)
    assert.equal(resolveDrop(release, Number.NaN).dropDip, 0)
    assert.equal(resolveDrop(release, Number.POSITIVE_INFINITY).dropDip, 0)
    assert.equal(resolveDrop({ ...release, releaseY: Number.NEGATIVE_INFINITY }, 100).dropDip, 0)
    assert.equal(resolveDrop({ ...release, direction: 9 as never }, 300).direction, 1)
    assert.equal(resolveDrop({ ...release, direction: -9 as never }, 300).direction, 1)
    const bad = resolveDrop(
      { movedDip: Number.NaN, releaseSpeedDipPerSec: Number.POSITIVE_INFINITY, direction: 1, releaseY: 300 },
      310,
    )
    assert.equal(bad.dropDip, 10)
    assert.equal(bad.severity, 'soft', '坏速度/坏位移按 0，仅按真实下坠 10 DIP 判 soft')
  })
})
