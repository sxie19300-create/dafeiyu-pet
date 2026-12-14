// MovementEngine 表演引导（guide）单测：抱鼠标/窥边共用的"朝显式目标积分"路径。
//
// 覆盖：
//   - 严格优先级：拖拽 > interactionMode 冻结 > guide > hold > 自由滑行 > 自主运动；
//   - 两段引导到点：路点容差 12 DIP 切第二段、终点（引擎到点半径 6 DIP 且低速）吸附并 settled；
//   - 目标先夹进注入 stage，hold 也把当前位置夹进 stage（阶段 A 边界缺口）；
//   - 速度系数夹到 [0.05, 1.5]、缺省 1，实际速度不超过物理上限 × 有效系数；
//   - 不消耗 RNG：先 guide 再自主运动，与"同 seed、同起点直接自主运动"逐帧一致；
//   - guide 退出后恢复自主运动，自由滑行被 guide 接管并清掉。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BehaviorState, CharacterAction, InteractionMode } from '../../../src/shared/contracts.js'
import {
  MOVING_SPEED_EPS_DIP_PER_SEC,
  MovementEngine,
  type MovementGuide,
  type MovementInput,
  type MovementOutput,
} from '../../../src/renderer/movement/movement.js'
import { clampToStage, type StageRect } from '../../../src/renderer/movement/collision.js'
import { DEFAULT_PHYSICS_CONFIG, type MotionState } from '../../../src/renderer/movement/physics.js'

const STAGE: StageRect = { x: 0, y: 0, width: 320, height: 336 }
const BIG_STAGE: StageRect = { x: 0, y: 0, width: 4000, height: 4000 }
const RADIUS = 44
const MAX_SPEED = DEFAULT_PHYSICS_CONFIG.maxSpeedDipPerSec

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

function speedOf(state: MotionState): number {
  return Math.hypot(state.vx, state.vy)
}

function assertInStage(state: MotionState, stage: StageRect, radius: number = RADIUS): void {
  const clamped = clampToStage(state, stage, radius)
  assert.equal(clamped.hitX, false, `x=${state.x} 越出活动区`)
  assert.equal(clamped.hitY, false, `y=${state.y} 越出活动区`)
}

/** 通用不变量：有限、在 stage 内、moving 与速度自洽、settled 不同时 moving、速度不超物理上限。 */
function assertInvariants(output: MovementOutput, stage: StageRect, radius: number = RADIUS): void {
  const s = output.state
  for (const value of [s.x, s.y, s.vx, s.vy, s.angularVelocity]) {
    assert.ok(Number.isFinite(value), `出现非有限物理量：${JSON.stringify(s)}`)
  }
  assertInStage(s, stage, radius)
  assert.equal(output.moving, speedOf(s) > MOVING_SPEED_EPS_DIP_PER_SEC, 'moving 应与速度自洽')
  if (output.settled) assert.equal(output.moving, false, 'settled 时不应 moving')
  assert.ok(speedOf(s) <= MAX_SPEED + 1e-6, `速度 ${speedOf(s)} 超过物理上限`)
}

function freshEngine(seed: number = 7): MovementEngine {
  const engine = new MovementEngine(seed)
  engine.reset({ x: 160, y: 168 })
  return engine
}

/** 以固定 dt 跑引导直到到点 settled；返回所有输出与帧数（带上限防死循环）。 */
function guideUntilSettled(
  engine: MovementEngine,
  target: Readonly<{ x: number; y: number }>,
  options: Readonly<{ speedScale?: number; stage?: StageRect; maxFrames?: number; dtMs?: number }> = {},
): { outputs: MovementOutput[]; frames: number } {
  const stage = options.stage ?? STAGE
  const outputs: MovementOutput[] = []
  const maxFrames = options.maxFrames ?? 2000
  for (let index = 0; index < maxFrames; index += 1) {
    const output = engine.update(frame({
      dtMs: options.dtMs ?? 16,
      stage,
      guide: { target, speedScale: options.speedScale },
    }))
    assertInvariants(output, stage)
    outputs.push(output)
    if (output.settled) return { outputs, frames: index + 1 }
  }
  assert.fail(`引导在 ${maxFrames} 帧内未到点 (target=${JSON.stringify(target)})`)
}

describe('MovementEngine guide：优先级', () => {
  it('guide 优先于 hold：同时给出时仍朝目标移动并到点吸附', () => {
    const engine = freshEngine()
    const target = { x: 250, y: 100 }
    let sawMoving = false
    let sawSettled = false
    for (let index = 0; index < 600; index += 1) {
      const out = engine.update(frame({ stage: STAGE, hold: true, guide: { target, speedScale: 0.3 } }))
      assertInvariants(out, STAGE)
      if (out.moving) sawMoving = true
      if (out.settled) {
        // 到点：吸附 target、清速度、settled=true、moving=false。
        sawSettled = true
        assert.deepEqual({ x: out.state.x, y: out.state.y }, target)
        assert.equal(out.state.vx, 0)
        assert.equal(out.state.vy, 0)
        assert.equal(out.state.angularVelocity, 0)
        assert.equal(out.moving, false)
        break
      }
      assert.equal(out.settled, false)
    }
    assert.equal(sawMoving, true, 'guide+hold 时不应被 hold 冻结（应在移动）')
    assert.equal(sawSettled, true, 'guide 应能到点')
  })

  it('interactionMode 冻结优先于 guide：talking/chat-input/dragged 都不移动，解除后继续引导', () => {
    for (const mode of ['talking', 'chat-input', 'dragged'] as InteractionMode[]) {
      const engine = freshEngine()
      const guide: MovementGuide = { target: { x: 260, y: 90 }, speedScale: 0.3 }
      for (let index = 0; index < 10; index += 1) {
        const out = engine.update(frame({ interactionMode: mode, guide }))
        assertInvariants(out, STAGE)
        assert.equal(out.state.x, 160, `${mode} 冻结期间不应被 guide 带动`)
        assert.equal(out.state.y, 168, `${mode} 冻结期间不应被 guide 带动`)
        assert.equal(out.moving, false)
      }
      const resumed = engine.update(frame({ interactionMode: 'none', guide }))
      assert.ok(resumed.moving, `${mode} 解除后 guide 应恢复`)
      assert.ok(resumed.state.x > 160 || resumed.state.y < 168)
    }
  })

  it('拖拽优先于 guide：跟随指针（按半径夹取），不朝 guide 目标移动', () => {
    const engine = freshEngine()
    engine.update(frame())
    engine.beginDrag({ x: 160, y: 168 })
    engine.updateDrag({ x: 180, y: 168 }, 1000)
    const out = engine.update(frame({
      drag: { active: true, pointer: { x: 260, y: 120 } },
      guide: { target: { x: 60, y: 250 }, speedScale: 0.5 },
    }))
    assert.equal(out.state.x, 260)
    assert.equal(out.state.y, 120)
    assert.equal(out.state.vx, 0)
    assert.equal(out.state.vy, 0)
    assert.equal(out.moving, false)
    assert.equal(out.settled, false)
    assertInvariants(out, STAGE)
  })

  it('自由滑行被 guide 接管：清掉 isFreeFlight，首帧按引导速度系数行驶', () => {
    const engine = freshEngine()
    engine.update(frame())
    engine.beginDrag({ x: 160, y: 168 })
    let px = 160
    for (let index = 1; index <= 10; index += 1) {
      px += 12
      engine.updateDrag({ x: px, y: 168 }, 1000 + index * 16)
    }
    engine.endDrag(1000 + 10 * 16)
    assert.equal(engine.isFreeFlight, true, '快速拖动后松手应进入自由滑行')
    assert.ok(speedOf(engine.state) > 24)

    const target = { x: 2400, y: 1600 }
    const out = engine.update(frame({
      stage: BIG_STAGE,
      guide: { target, speedScale: 0.23 },
    }))
    assertInvariants(out, BIG_STAGE)
    assert.equal(engine.isFreeFlight, false, 'guide 接管后自由滑行标志必须被清掉')
    // 进入引导首帧清残余速度后按加速度上限起步：速度不可能还是抛出速度，且不超过引导巡航上限。
    assert.ok(speedOf(out.state) <= MAX_SPEED * 0.23 + 1e-6, `首帧速度 ${speedOf(out.state)} 超过引导上限`)
    assert.ok(out.moving, '接管后应向目标移动')
    const before = { x: out.state.x, y: out.state.y }
    for (let index = 0; index < 30; index += 1) {
      const next = engine.update(frame({ stage: BIG_STAGE, guide: { target, speedScale: 0.23 } }))
      assertInvariants(next, BIG_STAGE)
      assert.ok(speedOf(next.state) <= MAX_SPEED * 0.23 + 1e-6)
    }
    assert.ok(Math.hypot(engine.state.x - before.x, engine.state.y - before.y) > 10, '应沿引导持续前进')
  })

  it('guide 退出后恢复自主运动，且不修改 behavior/action 输入', () => {
    const engine = freshEngine()
    assertInvariants(engine.update(frame({ guide: { target: { x: 250, y: 100 }, speedScale: 0.23 } })), STAGE)
    const input: MovementInput = frame({
      behavior: 'wander',
      action: 'walk',
      guide: null,
    })
    let resumed = false
    let previous = engine.state
    for (let index = 0; index < 120; index += 1) {
      const out = engine.update(input)
      assertInvariants(out, STAGE)
      assert.equal(input.behavior, 'wander')
      assert.equal(input.action, 'walk')
      if (Math.hypot(out.state.x - previous.x, out.state.y - previous.y) > 0.5) resumed = true
      previous = out.state
    }
    assert.equal(resumed, true, 'guide 退出后应重新选择目标并自主移动')
  })

  it('guide 期间不写入输入对象（只读契约）', () => {
    const engine = freshEngine()
    const writes: string[] = []
    const base = frame({ guide: { target: { x: 250, y: 100 } } })
    const guarded = new Proxy(base, {
      set(_target, property) {
        writes.push(String(property))
        throw new Error(`不得写入输入字段：${String(property)}`)
      },
      deleteProperty(_target, property) {
        writes.push(`delete:${String(property)}`)
        throw new Error(`不得删除输入字段：${String(property)}`)
      },
    })
    for (let index = 0; index < 30; index += 1) engine.update(guarded)
    assert.deepEqual(writes, [])
    assert.equal(base.behavior as BehaviorState, 'wander')
    assert.equal(base.action as CharacterAction, 'walk')
  })
})

describe('MovementEngine guide：两段到点与吸附', () => {
  it('cuddle 两段引导：路点 12 DIP 容差切第二段，终点 8 DIP 且低速转 hold', () => {
    const engine = freshEngine()
    const waypoint = { x: 110, y: 96 }
    const target = { x: 250, y: 120 }
    const approachScale = 0.23
    const closeScale = 0.14
    // 第一段：朝路点；到路点 12 DIP 容差内切第二段（与 app.ts 的 advanceCuddle 同口径）。
    let segment1MaxSpeed = 0
    let frames = 0
    let switched = false
    for (; frames < 1000; frames += 1) {
      const out = engine.update(frame({
        guide: { target: waypoint, speedScale: approachScale },
        hold: false,
      }))
      assertInvariants(out, STAGE)
      segment1MaxSpeed = Math.max(segment1MaxSpeed, speedOf(out.state))
      if (Math.hypot(out.state.x - waypoint.x, out.state.y - waypoint.y) <= 12) {
        switched = true
        break
      }
    }
    assert.equal(switched, true, '第一段应在有限帧内进入路点 12 DIP 容差')
    assert.ok(segment1MaxSpeed <= MAX_SPEED * approachScale + 1e-6, `第一段最大速度 ${segment1MaxSpeed} 超限`)
    assert.ok(segment1MaxSpeed > MAX_SPEED * approachScale * 0.6, '第一段应达到接近巡航速度（速度系数生效）')
    // 第二段：切到最终目标；引导持续期间保留速度（不重置 guiding），速度系数更慢。
    let settled = false
    let maxSpeedSegment2 = 0
    let tailSpeed = Number.POSITIVE_INFINITY
    let secondFrames = 0
    for (; secondFrames < 1500; secondFrames += 1) {
      const out = engine.update(frame({
        guide: { target, speedScale: closeScale },
        hold: false,
      }))
      assertInvariants(out, STAGE)
      if (secondFrames > 60) maxSpeedSegment2 = Math.max(maxSpeedSegment2, speedOf(out.state))
      if (out.settled) {
        settled = true
        assert.deepEqual({ x: out.state.x, y: out.state.y }, target)
        assert.equal(out.state.vx, 0)
        assert.equal(out.state.vy, 0)
        assert.equal(out.moving, false)
        break
      }
      tailSpeed = Math.min(tailSpeed, speedOf(out.state))
    }
    assert.equal(settled, true, '第二段应到点并 settled')
    assert.ok(secondFrames > 5, '第二段不应瞬移')
    assert.ok(maxSpeedSegment2 <= MAX_SPEED * closeScale + 1e-6, `第二段稳定后最大速度 ${maxSpeedSegment2} 超过巡航上限`)
    assert.ok(tailSpeed <= MAX_SPEED * closeScale + 1e-6, '第二段末段速度应收敛到巡航上限内')
  })

  it('未到点 settled=false；已到点后原地保持也能稳定 settled', () => {
    const engine = freshEngine()
    const target = { x: 240, y: 110 }
    const outputs: MovementOutput[] = []
    for (let index = 0; index < 900; index += 1) {
      const out = engine.update(frame({ guide: { target, speedScale: 0.3 } }))
      assertInvariants(out, STAGE)
      outputs.push(out)
      if (outputs.length === 1) {
        assert.equal(out.settled, false, '刚起步不应 settled')
        assert.equal(out.moving, true, '刚起步应在移动')
      }
    }
    const last = outputs[outputs.length - 1]!
    assert.equal(last.settled, true)
    assert.deepEqual({ x: last.state.x, y: last.state.y }, target)
    // 到点后继续传同一 guide：吸附保持、不抖动、仍 settled。
    for (let index = 0; index < 10; index += 1) {
      const held = engine.update(frame({ guide: { target, speedScale: 0.3 } }))
      assert.equal(held.settled, true)
      assert.equal(held.moving, false)
      assert.deepEqual({ x: held.state.x, y: held.state.y }, target)
    }
  })

  it('目标已在 6 DIP 内：立即吸附到目标并 settled', () => {
    const engine = freshEngine()
    const target = { x: 163, y: 168 } // 距起点 3 DIP <= 到点半径 6
    const out = engine.update(frame({ guide: { target } }))
    assert.equal(out.settled, true)
    assert.equal(out.moving, false)
    assert.deepEqual({ x: out.state.x, y: out.state.y }, target)
    assert.equal(out.state.vx, 0)
    assert.equal(out.state.vy, 0)
  })

  it('目标越界：先按角色半径夹进注入 stage，再积分并到夹取点 settled', () => {
    const engine = freshEngine()
    const { outputs } = guideUntilSettled(engine, { x: 10_000, y: -10_000 }, { speedScale: 1, maxFrames: 2000 })
    for (const out of outputs) assertInvariants(out, STAGE)
    const last = outputs[outputs.length - 1]!
    assert.equal(last.settled, true)
    // STAGE 320×336、半径 44 → 可用范围 x∈[44,276]、y∈[44,292]。
    assert.equal(last.state.x, 276)
    assert.equal(last.state.y, 44)
    assert.equal(last.moving, false)
  })

  it('peek 放宽 stage：能到达正常活动区之外的边缘目标（工作区外 32 DIP）', () => {
    const radius = 96
    const engine = new MovementEngine(5, { radiusDip: radius })
    engine.reset({ x: 960, y: 520 })
    // 工作区 1920×1040 正常 stage 为 [0,0,1920,1040]，窥边 stage 水平放宽 128 DIP。
    const widened: StageRect = { x: -128, y: 0, width: 2176, height: 1040 }
    const edgeTarget = { x: -32, y: 96 }
    const { outputs, frames } = guideUntilSettled(engine, edgeTarget, { speedScale: 0.3, stage: widened, maxFrames: 3000 })
    for (const out of outputs) assertInvariants(out, widened, radius)
    const last = outputs[outputs.length - 1]!
    assert.equal(last.settled, true)
    assert.deepEqual({ x: last.state.x, y: last.state.y }, edgeTarget)
    assert.ok(frames > 30)
    // 该点在正常 stage 下会被夹回：说明放宽 stage 真的生效（正常 stage 的可用 minX = 96）。
    const normalClamped = clampToStage(edgeTarget, { x: 0, y: 0, width: 1920, height: 1040 }, radius)
    assert.equal(normalClamped.hitX, true)
    assert.equal(normalClamped.x, 96)
    // 到点后仍留在放宽 stage 内、且在正常活动区之外（越界 32 DIP，由窗口自然裁切）。
    assert.ok(last.state.x < 0)
  })
})

describe('MovementEngine guide：速度上限与坏输入', () => {
  it('速度系数夹到 [0.05, 1.5]、缺省/NaN 为 1；实际速度不超过 maxSpeed × 有效系数', () => {
    const cases: ReadonlyArray<readonly [number | undefined, number]> = [
      [0.23, 0.23],
      [0.14, 0.14],
      [0.3, 0.3],
      [1, 1],
      [1.5, 1], // 积分器把系数再夹到 [0,1]
      [0.05, 0.05],
      [0.001, 0.05], // 低于下限 → 0.05
      [-3, 0.05],
      [0, 0.05],
      [Number.NaN, 1],
      [undefined, 1],
    ]
    const target = { x: 3900, y: 2000 }
    for (const [speedScale, effective] of cases) {
      const engine = freshEngine(11)
      let maxSpeed = 0
      for (let index = 0; index < 150; index += 1) {
        const guide: MovementGuide = speedScale === undefined ? { target } : { target, speedScale }
        const out = engine.update(frame({ stage: BIG_STAGE, guide }))
        assertInvariants(out, BIG_STAGE)
        assert.equal(out.settled, false)
        maxSpeed = Math.max(maxSpeed, speedOf(out.state))
      }
      const cap = MAX_SPEED * effective
      assert.ok(maxSpeed <= cap + 1e-6, `speedScale=${String(speedScale)} 最大速度 ${maxSpeed} 超过上限 ${cap}`)
      // 积分器每子步施加线性阻尼，稳态速度略低于名义巡航（系数 1 时约 755 DIP/s）；验证系数确实生效。
      assert.ok(maxSpeed >= cap * 0.8, `speedScale=${String(speedScale)} 最大速度 ${maxSpeed} 未接近上限 ${cap}`)
    }
  })

  it('坏目标（NaN/Infinity）视为无 guide：不产生 NaN，可退回 hold 或自主运动', () => {
    const engine = freshEngine()
    const bad = engine.update(frame({ hold: true, guide: { target: { x: Number.NaN, y: 0 } } }))
    assertInvariants(bad, STAGE)
    assert.equal(bad.state.x, 160)
    assert.equal(bad.state.y, 168)
    assert.equal(bad.moving, false)
    assert.equal(bad.settled, false)

    const engine2 = freshEngine()
    const out = engine2.update(frame({ guide: { target: { x: Number.POSITIVE_INFINITY, y: 100 } } }))
    assertInvariants(out, STAGE)
    for (let index = 0; index < 30; index += 1) {
      assertInvariants(engine2.update(frame({ guide: { target: { x: 100, y: Number.NaN } } })), STAGE)
    }
    assertInvariants(engine2.update(frame({ guide: null })), STAGE)
  })

  it('dtMs<=0 时 guide 保持原位，不 settled（未到点）也不消耗 RNG', () => {
    const engine = freshEngine()
    for (const dtMs of [0, -16, Number.NaN]) {
      const out = engine.update(frame({ dtMs, guide: { target: { x: 250, y: 100 } } }))
      assertInvariants(out, STAGE)
      assert.equal(out.state.x, 160)
      assert.equal(out.state.y, 168)
      assert.equal(out.moving, false)
      assert.equal(out.settled, false)
    }
  })

  it('hold 把当前位置夹进注入的 stage（阶段 A 边界缺口修复）并清速度', () => {
    const engine = new MovementEngine(3)
    engine.reset({ x: 160, y: 168 })
    // 先在大 stage 里走到右侧（x 超过正常 stage 的可用 maxX=276）。
    for (let index = 0; index < 120; index += 1) {
      engine.update(frame({ stage: BIG_STAGE, guide: { target: { x: 3200, y: 1800 }, speedScale: 1 } }))
    }
    assert.ok(engine.state.x > 276, '应已在大 stage 中越过正常右边界')
    const beforeY = engine.state.y
    const held = engine.update(frame({ stage: STAGE, hold: true }))
    assertInvariants(held, STAGE)
    assert.equal(held.state.x, 276, 'hold 应把越界位置夹回可用右边界')
    assert.ok(held.state.y <= 292 && held.state.y >= 44)
    if (beforeY < 292) assert.equal(held.state.y, beforeY, '未越界的轴不改动')
    assert.equal(held.state.vx, 0)
    assert.equal(held.state.vy, 0)
    assert.equal(held.moving, false)
    assert.equal(held.settled, false)
    // hold 之后仍可被 guide 引导离开（且不会残留旧速度）。
    const next = engine.update(frame({ stage: STAGE, guide: { target: { x: 160, y: 168 }, speedScale: 0.3 } }))
    assertInvariants(next, STAGE)
    assert.equal(next.moving, true)
    assert.ok(next.state.vx < 0, '应朝左返回中心')
  })
})

describe('MovementEngine guide：不消耗 RNG', () => {
  const K = 40
  const N = 240

  function runAutonomous(engine: MovementEngine, frames: number): MovementOutput[] {
    const outputs: MovementOutput[] = []
    for (let index = 0; index < frames; index += 1) {
      const out = engine.update(frame({ dtMs: 16 }))
      assertInvariants(out, STAGE)
      outputs.push(out)
    }
    return outputs
  }

  it('先 guide 再自主运动 ≡ 同 seed、同起点直接自主运动（逐帧一致）', () => {
    // A：先做 K 帧 guide（位置改变、不消耗随机数）。
    const a = freshEngine(20261213)
    for (let index = 0; index < K; index += 1) {
      const out = a.update(frame({ guide: { target: { x: 250, y: 110 }, speedScale: 0.3 } }))
      assertInvariants(out, STAGE)
    }
    assert.ok(Math.hypot(a.state.x - 160, a.state.y - 168) > 5, 'guide 应已改变位置')
    // 用一帧 hold 清掉引导残余速度（hold 不消耗 RNG，已由下一用例单独验证），让两边都从静止出发。
    const stopped = a.update(frame({ hold: true }))
    assertInvariants(stopped, STAGE)
    assert.equal(stopped.state.vx, 0)
    assert.equal(stopped.state.vy, 0)
    const afterGuide = { x: a.state.x, y: a.state.y }
    const aAutonomous = runAutonomous(a, N)

    // B：同 seed、重置到 A 引导后的位置，不做任何 guide，直接自主运动。
    const b = new MovementEngine(20261213)
    b.reset(afterGuide)
    const bAutonomous = runAutonomous(b, N)

    // 若 guide 消耗过任何随机数或留下 target/dwell/freeFlight 残留，目标选择/停顿时长就会不同。
    for (let index = 0; index < N; index += 1) {
      assert.deepEqual(aAutonomous[index]!.state, bAutonomous[index]!.state, `第 ${index} 帧轨迹不一致`)
      assert.equal(aAutonomous[index]!.settled, bAutonomous[index]!.settled)
      assert.equal(aAutonomous[index]!.moving, bAutonomous[index]!.moving)
    }
    assert.ok(aAutonomous.some(out => out.moving), '自主运动应真的在走')
  })

  it('先 hold 再自主运动 ≡ 同 seed、同起点直接自主运动（hold 不消耗 RNG）', () => {
    const start = { x: 160, y: 168 }
    // D：先做 K 帧 hold（位置不变、不消耗随机数）。
    const d = new MovementEngine(20261213)
    d.reset(start)
    for (let index = 0; index < K; index += 1) {
      assertInvariants(d.update(frame({ hold: true })), STAGE)
    }
    const direct = new MovementEngine(20261213)
    direct.reset(start)
    const directAutonomous = runAutonomous(direct, N)
    const dAutonomous = runAutonomous(d, N)
    for (let index = 0; index < N; index += 1) {
      assert.deepEqual(dAutonomous[index]!.state, directAutonomous[index]!.state, `hold 后第 ${index} 帧轨迹不一致`)
    }
  })

  it('两段 guide 之间切换目标也不消耗 RNG（先路点再终点，之后自主轨迹与直接继续一致）', () => {
    const a = freshEngine(99)
    const waypoint = { x: 110, y: 96 }
    const target = { x: 250, y: 120 }
    for (let index = 0; index < 30; index += 1) {
      a.update(frame({ guide: { target: waypoint, speedScale: 0.23 } }))
    }
    for (let index = 0; index < 60; index += 1) {
      a.update(frame({ guide: { target, speedScale: 0.14 } }))
    }
    assert.ok(Math.hypot(a.state.x - 160, a.state.y - 168) > 5, '两段引导应已改变位置')
    // 一帧 hold 清掉残余速度（不消耗 RNG），之后与"同 seed、同起点直接自主运动"逐帧比较。
    const stopped = a.update(frame({ hold: true }))
    assertInvariants(stopped, STAGE)
    const stopAt = { x: a.state.x, y: a.state.y }
    const aAutonomous = runAutonomous(a, N)
    const b = new MovementEngine(99)
    b.reset(stopAt)
    const bAutonomous = runAutonomous(b, N)
    for (let index = 0; index < N; index += 1) {
      assert.deepEqual(aAutonomous[index]!.state, bAutonomous[index]!.state, `第 ${index} 帧轨迹不一致`)
    }
  })
})
