// MovementEngine 的行为/边界回归（SPECIFICATION 6.2 / 2.2 / 9.1，Phase 3 验收项）。
//
// 这些用例把"角色在窗口里自主活动"压缩成可复现的确定性模拟：
//   - 固定 seed + 固定输入序列 → 逐帧同输出（Phase 3 长时间回归的前提）；
//   - 位置永远在活动区内（不跑出有效屏幕区域）；
//   - moving 与速度自洽、settled 与停靠自洽（表现层据此切 walk/idle）；
//   - 拖动优先、松手后惯性、撞墙反弹、10 秒内停下；
//   - **绝不修改 behavior/action**（否则 Renderer 就成了第二套行为状态机）；
//   - 1 小时加速回归：不 NaN、不越界、不卡死、不速度爆炸。
//
// 时间全部由入参注入（dtMs/nowMs），不读 Date.now()/performance.now()。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BehaviorState, CharacterAction, InteractionMode, RectDip } from '../../../src/shared/contracts.js'
import {
  DOCKING_SLOTS,
  MOVING_SPEED_EPS_DIP_PER_SEC,
  MovementEngine,
  type MovementInput,
  type MovementOutput,
} from '../../../src/renderer/movement/movement.js'
import { clampToStage, dockingPoint, type StageRect } from '../../../src/renderer/movement/collision.js'
import { DEFAULT_PHYSICS_CONFIG, type MotionState } from '../../../src/renderer/movement/physics.js'

const STAGE: StageRect = { x: 0, y: 0, width: 320, height: 336 }
const RADIUS = 44

/** 一帧输入模板：只覆盖需要变化的字段。 */
function frame(overrides: Partial<MovementInput> = {}): MovementInput {
  return {
    dtMs: 100,
    behavior: 'wander',
    action: 'walk',
    interactionMode: 'none',
    stage: STAGE,
    drag: null,
    ...overrides,
  }
}

function speedOf(state: MotionState): number {
  return Math.hypot(state.vx, state.vy)
}

/** 断言位置在活动区内：等价于"再夹一次不会发生任何改变"。 */
function assertInStage(state: MotionState, stage: StageRect, radius: number): void {
  const clamped = clampToStage(state, stage, radius)
  assert.equal(clamped.hitX, false, `x=${state.x} 越出活动区 [${stage.x}, ${stage.x + stage.width}]`)
  assert.equal(clamped.hitY, false, `y=${state.y} 越出活动区 [${stage.y}, ${stage.y + stage.height}]`)
}

/** 每帧通用不变量：有限、在活动区内、moving 与速度自洽。 */
function assertFrameInvariants(output: MovementOutput, stage: StageRect, radius: number): void {
  const { state } = output
  for (const value of [state.x, state.y, state.vx, state.vy, state.angularVelocity]) {
    assert.ok(Number.isFinite(value), `出现非有限物理量：${JSON.stringify(state)}`)
  }
  assertInStage(state, stage, radius)
  assert.equal(
    output.moving,
    speedOf(state) > MOVING_SPEED_EPS_DIP_PER_SEC,
    `moving=${output.moving} 与速度 ${speedOf(state)} 不自洽`,
  )
  if (output.settled) assert.ok(!output.moving, 'settled 时不应同时 moving')
  assert.ok(speedOf(state) <= DEFAULT_PHYSICS_CONFIG.maxSpeedDipPerSec + 1e-6, '速度应在物理上限内')
}

/** 跑 n 帧，返回输出序列（同时逐帧断言不变量）。 */
function runFrames(engine: MovementEngine, inputFor: (index: number) => MovementInput, frames: number): MovementOutput[] {
  const outputs: MovementOutput[] = []
  for (let index = 0; index < frames; index += 1) {
    const input = inputFor(index)
    const output = engine.update(input)
    assertFrameInvariants(output, input.stage, RADIUS)
    outputs.push(output)
  }
  return outputs
}

/** 造一个"写入即抛错"的输入代理：MovementEngine 只要碰输入字段就会失败。 */
function guardedInput(base: MovementInput, writes: string[]): MovementInput {
  return new Proxy(base, {
    set(_target, property) {
      writes.push(String(property))
      throw new Error(`MovementEngine 不得写入输入字段：${String(property)}`)
    },
    deleteProperty(_target, property) {
      writes.push(`delete:${String(property)}`)
      throw new Error(`MovementEngine 不得删除输入字段：${String(property)}`)
    },
  })
}

describe('MovementEngine 自主运动（60 秒确定性模拟）', () => {
  it('位置始终在活动区内、moving 与速度自洽、无 NaN', () => {
    const engine = new MovementEngine(7)
    engine.reset({ x: 160, y: 168 })
    const outputs = runFrames(engine, () => frame(), 600)
    const settledFrames = outputs.filter(output => output.settled).length
    assert.ok(settledFrames > 0, '游荡过程中应该至少有一次停靠（到点后停一会儿）')
  })

  it('wander 时确实会移动（位移累积 > 200 DIP），并在到点后 settled', () => {
    const engine = new MovementEngine(7)
    engine.reset({ x: 160, y: 168 })
    let previous = engine.state
    let travelled = 0
    let settledFrames = 0
    let movedAgainAfterSettle = false
    let settledSeen = false
    for (let index = 0; index < 600; index += 1) {
      const output = engine.update(frame())
      travelled += Math.hypot(output.state.x - previous.x, output.state.y - previous.y)
      previous = output.state
      if (output.settled) {
        settledFrames += 1
        settledSeen = true
      } else if (settledSeen && output.moving) {
        // 到点停一会儿后必须重新出发（"到点后停一会儿再选下一个"）。
        movedAgainAfterSettle = true
      }
    }
    assert.ok(travelled > 200, `60 秒位移累积只有 ${travelled} DIP，角色几乎没动`)
    assert.ok(settledFrames > 0, '到点后应进入 settled（表现层可切 idle）')
    assert.ok(movedAgainAfterSettle, '停靠后应重新选择目标继续游荡')
  })

  it('wander/explore/approach 三种游荡类行为都会移动，play 也会在附近活动', () => {
    const cases: ReadonlyArray<readonly [BehaviorState, CharacterAction]> = [
      ['wander', 'walk'],
      ['explore', 'look'],
      ['approach', 'walk'],
      ['play', 'play'],
    ]
    for (const [behavior, action] of cases) {
      const engine = new MovementEngine(17)
      engine.reset({ x: 160, y: 168 })
      let previous = engine.state
      let travelled = 0
      for (let index = 0; index < 600; index += 1) {
        const output = engine.update(frame({ behavior, action }))
        travelled += Math.hypot(output.state.x - previous.x, output.state.y - previous.y)
        previous = output.state
      }
      assert.ok(travelled > 100, `${behavior} 60 秒只走了 ${travelled} DIP`)
    }
  })

  it('16.7ms 帧率下同样保持有界、有限', () => {
    const engine = new MovementEngine(13)
    engine.reset({ x: 160, y: 168 })
    runFrames(engine, () => frame({ dtMs: 16.7 }), 600)
  })

  it('idle/rest/sleep 会趋向停靠点并 settled=true', () => {
    const cases: ReadonlyArray<readonly [BehaviorState, CharacterAction]> = [
      ['idle', 'idle'],
      ['rest', 'stretch'],
      ['sleep', 'sleep'],
    ]
    for (const [behavior, action] of cases) {
      const engine = new MovementEngine(3)
      // 从偏上方的位置出发：最近的停靠点不是当前位置，必须真的"游过去"。
      engine.reset({ x: 60, y: 60 })
      const start = engine.state
      let output: MovementOutput | null = null
      for (let index = 0; index < 300; index += 1) output = engine.update(frame({ behavior, action }))
      assert.ok(output !== null)
      assert.equal(output.settled, true, `${behavior} 应最终停靠`)
      assert.equal(output.moving, false)
      const travelled = Math.hypot(output.state.x - start.x, output.state.y - start.y)
      assert.ok(travelled > 20, `${behavior} 应朝停靠点移动，实际位移 ${travelled}`)
      const nearest = Math.min(
        ...DOCKING_SLOTS.map(slot => {
          const point = dockingPoint(STAGE, RADIUS, slot)
          return Math.hypot(output!.state.x - point.x, output!.state.y - point.y)
        }),
      )
      assert.ok(nearest <= 0.5, `${behavior} 最终应停在某个停靠点上，实际距离 ${nearest}`)
    }
  })

  it('活动区收缩（换屏/resize）后下一帧就把角色夹回区内', () => {
    const engine = new MovementEngine(5)
    engine.reset({ x: 280, y: 300 })
    engine.update(frame())
    const smaller: StageRect = { x: 0, y: 0, width: 120, height: 120 }
    const output = engine.update(frame({ stage: smaller }))
    assertInStage(output.state, smaller, RADIUS)
    assert.equal(output.hitBoundary, true, '活动区收缩应上报撞墙（表现层做挤压）')
  })

  it('interactionMode=talking/chat-input 时原地停住（不读时钟也不乱跑）', () => {
    const engine = new MovementEngine(9)
    engine.reset({ x: 160, y: 168 })
    for (let index = 0; index < 20; index += 1) engine.update(frame())
    let output: MovementOutput | null = null
    for (let index = 0; index < 100; index += 1) {
      output = engine.update(frame({ interactionMode: 'chat-input' }))
    }
    assert.ok(output !== null)
    assert.ok(speedOf(output.state) <= MOVING_SPEED_EPS_DIP_PER_SEC, `应停住，实际速度 ${speedOf(output.state)}`)
    assert.equal(output.moving, false)
  })

  it('hold() 立即原地停驻，菜单打开期间不漂移、不改变当前位置', () => {
    const engine = new MovementEngine(9)
    engine.reset({ x: 160, y: 168 })
    let moving = false
    for (let index = 0; index < 60; index += 1) {
      engine.update(frame())
      if (speedOf(engine.state) > 0) { moving = true; break }
    }
    assert.equal(moving, true, '前置：角色应处于自主移动中')
    const before = { ...engine.state }
    engine.hold()
    assert.equal(speedOf(engine.state), 0)
    assert.deepEqual({ x: engine.state.x, y: engine.state.y }, { x: before.x, y: before.y })
    for (let index = 0; index < 20; index += 1) {
      const output = engine.update(frame({ interactionMode: 'talking' }))
      assert.equal(speedOf(output.state), 0)
      assert.equal(output.moving, false)
      assert.deepEqual({ x: output.state.x, y: output.state.y }, { x: before.x, y: before.y })
    }
  })
})

describe('MovementEngine 拖拽 / 抛出 / 惯性', () => {
  it('update 传入 drag 时直接跟随指针（夹在边界内），且不算 settled/moving', () => {
    const engine = new MovementEngine(11)
    engine.reset({ x: 160, y: 168 })
    engine.update(frame())
    const inside = engine.update(frame({ drag: { active: true, pointer: { x: 200, y: 120 } } }))
    assert.deepEqual({ x: inside.state.x, y: inside.state.y }, { x: 200, y: 120 })
    assert.equal(inside.moving, false)
    assert.equal(inside.settled, false)
    assert.equal(speedOf(inside.state), 0)

    // 拖到边界外：位置被夹取，并上报撞墙。
    const outside = engine.update(frame({ drag: { active: true, pointer: { x: -500, y: 1000 } } }))
    assert.deepEqual({ x: outside.state.x, y: outside.state.y }, { x: 44, y: 292 })
    assert.equal(outside.hitBoundary, true)
  })

  it('beginDrag/updateDrag 跟随指针，endDrag 后进入惯性并撞墙反弹，10 秒内停下', () => {
    const engine = new MovementEngine(11)
    engine.reset({ x: 160, y: 168 })
    engine.update(frame())

    engine.beginDrag({ x: 160, y: 168 })
    let pointerX = 160
    for (let index = 1; index <= 10; index += 1) {
      pointerX += 8
      engine.updateDrag({ x: pointerX, y: 168 }, 1000 + index * 16)
    }
    // 拖动期间位置 = 指针（且都在活动区内）。
    assert.deepEqual({ x: engine.state.x, y: engine.state.y }, { x: 240, y: 168 })
    assert.equal(speedOf(engine.state), 0, '拖动期间不留速度')
    assert.deepEqual(engine.checkpoint(), { x: 240, y: 168 })

    engine.endDrag(1000 + 10 * 16)
    assert.ok(speedOf(engine.state) > 100, `松手后应有抛出速度，实际 ${speedOf(engine.state)}`)

    let bounced = false
    let stopped = false
    for (let index = 0; index < 1000; index += 1) {
      const output = engine.update(frame({ dtMs: 10, behavior: 'rest', action: 'stretch' }))
      if (output.hitBoundary) bounced = true
      if (!output.moving && index > 0) stopped = true
    }
    assert.ok(bounced, '抛向墙边时应发生反弹（hitBoundary）')
    assert.ok(stopped, '惯性应在 10 秒内衰减到静止')
    assert.equal(engine.update(frame({ behavior: 'rest', action: 'stretch' })).moving, false)
  })

  it('endDrag 时没有采样（原地松手）不产生速度', () => {
    const engine = new MovementEngine(2)
    engine.reset({ x: 160, y: 168 })
    engine.update(frame())
    engine.beginDrag({ x: 160, y: 168 })
    engine.endDrag(2000)
    assert.equal(speedOf(engine.state), 0)
  })

  it('拖动后的指针仍被夹取在活动区内', () => {
    const engine = new MovementEngine(2)
    engine.reset({ x: 160, y: 168 })
    engine.update(frame())
    engine.beginDrag({ x: 160, y: 168 })
    engine.updateDrag({ x: 9999, y: -9999 }, 100)
    assert.deepEqual({ x: engine.state.x, y: engine.state.y }, { x: 276, y: 44 })
  })

  it('dockOnIdle=false 时空闲状态就地安顿，不跑回屏幕边缘停靠点', () => {
    const engine = new MovementEngine(7, { dockOnIdle: false })
    engine.reset({ x: 112, y: 128 })
    let output: MovementOutput | null = null
    for (let index = 0; index < 120; index += 1) {
      output = engine.update(frame({ behavior: 'idle', action: 'idle' }))
    }
    assert.ok(output !== null)
    assert.equal(output.settled, true)
    assert.ok(Math.hypot(output.state.x - 112, output.state.y - 128) <= 1)
  })
})

describe('MovementEngine 确定性', () => {
  it('同 seed + 同输入序列逐帧完全一致', () => {
    const behaviors: readonly BehaviorState[] = ['wander', 'play', 'explore', 'idle', 'approach', 'rest', 'sleep']
    const actions: readonly CharacterAction[] = ['walk', 'play', 'look', 'idle', 'walk', 'stretch', 'sleep']

    function run(): MovementOutput[] {
      const engine = new MovementEngine(1234)
      engine.reset({ x: 160, y: 168 })
      const outputs: MovementOutput[] = []
      for (let index = 0; index < 600; index += 1) {
        const slot = Math.floor(index / 85) % behaviors.length
        outputs.push(engine.update(frame({ behavior: behaviors[slot], action: actions[slot] })))
      }
      return outputs
    }

    const first = run()
    const second = run()
    assert.equal(first.length, second.length)
    for (let index = 0; index < first.length; index += 1) {
      assert.deepEqual(first[index], second[index], `第 ${index} 帧不一致`)
    }
  })

  it('不同 seed 产生不同的游荡轨迹（RNG 确实被注入并生效）', () => {
    function trace(seed: number): string {
      const engine = new MovementEngine(seed)
      engine.reset({ x: 160, y: 168 })
      let output: MovementOutput | null = null
      for (let index = 0; index < 60; index += 1) output = engine.update(frame())
      assert.ok(output !== null)
      return `${output.state.x.toFixed(3)},${output.state.y.toFixed(3)}`
    }
    assert.notEqual(trace(1), trace(2))
  })
})

describe('MovementEngine 不得修改 behavior/action', () => {
  it('整个模拟过程不写入任何输入字段（代理写入即抛错）', () => {
    const engine = new MovementEngine(21)
    engine.reset({ x: 160, y: 168 })
    const writes: string[] = []
    const behavior: BehaviorState = 'wander'
    const action: CharacterAction = 'walk'
    const interactionMode: InteractionMode = 'none'
    const stage: RectDip = STAGE
    const base: MovementInput = {
      dtMs: 100,
      behavior,
      action,
      interactionMode,
      stage,
      drag: null,
    }
    for (let index = 0; index < 200; index += 1) {
      engine.update(guardedInput(base, writes))
    }
    // 拖动/抛出路径同样只读。
    engine.beginDrag({ x: 160, y: 168 })
    for (let index = 0; index < 10; index += 1) engine.updateDrag({ x: 170 + index, y: 168 }, 1000 + index * 16)
    engine.endDrag(1150)
    for (let index = 0; index < 100; index += 1) engine.update(guardedInput(base, writes))

    assert.deepEqual(writes, [], `MovementEngine 写入了输入字段：${writes.join(',')}`)
    assert.equal(base.behavior, 'wander')
    assert.equal(base.action, 'walk')
    assert.equal(base.interactionMode, 'none')
  })
})

describe('MovementEngine 加速长时回归（1 小时）', () => {
  it('36000 帧后无 NaN、位置有界、位移持续累积、速度不爆炸', () => {
    const engine = new MovementEngine(99)
    engine.reset({ x: 160, y: 168 })
    let previous = engine.state
    let travelled = 0
    let maxSpeed = 0
    let bouncedFrames = 0
    for (let index = 0; index < 36_000; index += 1) {
      const output = engine.update(frame())
      const { state } = output
      assert.ok(Number.isFinite(state.x) && Number.isFinite(state.y), `第 ${index} 帧出现 NaN`)
      assert.ok(Number.isFinite(state.vx) && Number.isFinite(state.vy), `第 ${index} 帧速度 NaN`)
      assertInStage(state, STAGE, RADIUS)
      const speed = speedOf(state)
      assert.ok(speed <= DEFAULT_PHYSICS_CONFIG.maxSpeedDipPerSec + 1e-6, `第 ${index} 帧速度爆炸：${speed}`)
      maxSpeed = Math.max(maxSpeed, speed)
      if (output.hitBoundary) bouncedFrames += 1
      travelled += Math.hypot(state.x - previous.x, state.y - previous.y)
      previous = state
    }
    assert.ok(travelled > 1000, `1 小时累积位移只有 ${travelled} DIP，说明角色卡死不动`)
    assert.ok(maxSpeed > 100, `从未真正移动过（峰值速度 ${maxSpeed}）`)
    // 自主目标都在活动区内，正常游荡不该频繁撞墙（撞墙只应来自惯性/边界收缩）。
    assert.ok(bouncedFrames < 100, `自主游荡撞墙次数异常：${bouncedFrames}`)
  })
})
