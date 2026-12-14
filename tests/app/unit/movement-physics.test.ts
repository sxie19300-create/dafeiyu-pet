// 自主运动物理原语的确定性测试（SPECIFICATION 6.1 / 6.2 / 10 章"不得虚假验收"）。
//
// 这里不读真实时钟、不引 electron/DOM：物理与碰撞都是纯函数，用固定 dt 序列驱动即可。
// 每个用例钉住一条"为什么"：
//   - 朝目标能收敛（否则自主移动看起来像漂移）；
//   - 速度/加速度/角速度有界（否则一次坏输入把角色甩出屏幕）；
//   - 阻尼用精确指数衰减（否则"100ms 一大步"与"10×10ms 小步"结果不一致，回归无法比对）；
//   - dt 为 0/NaN/负值时原样返回（渲染循环里一次坏 dt 不能变成瞬移）；
//   - 大 dt 切子步后与多次小步结果接近（窗口挂起恢复、掉帧是常态）；
//   - 边界夹取/反弹/停靠点在任意坐标（含负坐标活动区）都成立。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_PHYSICS_CONFIG,
  estimateThrowVelocity,
  integrateFree,
  integrateToward,
  resolvePhysicsConfig,
  type MotionState,
  type PhysicsConfig,
} from '../../../src/renderer/movement/physics.js'
import {
  bounceVelocity,
  clampToStage,
  dockingPoint,
  type DockingSlot,
  type StageRect,
} from '../../../src/renderer/movement/collision.js'

const CONFIG: PhysicsConfig = DEFAULT_PHYSICS_CONFIG

/** 造一个静止物理状态；避免每个用例重复四个零。 */
function motion(x = 0, y = 0, vx = 0, vy = 0, angularVelocity = 0): MotionState {
  return { x, y, vx, vy, angularVelocity }
}

function speedOf(state: MotionState): number {
  return Math.hypot(state.vx, state.vy)
}

describe('integrateToward 朝目标加速', () => {
  it('1 秒后距离明显缩小，且不移出目标方向', () => {
    const target = { x: 500, y: 0 }
    let state = motion()
    for (let index = 0; index < 60; index += 1) {
      state = integrateToward(state, target, 1000 / 60, CONFIG)
    }
    const remaining = Math.hypot(target.x - state.x, target.y - state.y)
    assert.ok(remaining < 100, `1 秒后应明显靠近目标，实际剩余 ${remaining}`)
    // 目标在右上方不会出现：这里目标在正 x 轴上，y 必须保持不动。
    assert.ok(Math.abs(state.y) < 1e-6, `y 不该漂移：${state.y}`)
    assert.ok(state.x > 0)
  })

  it('速度受加速度上限约束：每一步的速度变化不超过 maxAccel·dt', () => {
    const dtMs = 16.7
    const dtSec = dtMs / 1000
    const before = motion()
    const after = integrateToward(before, { x: 500, y: 0 }, dtMs, CONFIG)
    const deltaV = speedOf(after)
    // 阻尼只会让速度更小，因此上限就是 maxAccel·dt（留 1% 浮点容差）。
    assert.ok(
      deltaV <= CONFIG.maxAccelDipPerSec2 * dtSec * 1.01,
      `单步速度增量 ${deltaV} 超过加速度上限允许值 ${CONFIG.maxAccelDipPerSec2 * dtSec}`,
    )
    assert.ok(deltaV > 0, '朝目标加速时速度应大于 0')
  })

  it('全程速度不超过 maxSpeedDipPerSec、角速度不超过 maxAngularVelocity', () => {
    let state = motion()
    for (let index = 0; index < 600; index += 1) {
      state = integrateToward(state, { x: 320, y: 168 }, 50, CONFIG)
      assert.ok(Number.isFinite(state.x) && Number.isFinite(state.y))
      assert.ok(speedOf(state) <= CONFIG.maxSpeedDipPerSec + 1e-6, `速度越界：${speedOf(state)}`)
      assert.ok(Math.abs(state.angularVelocity) <= CONFIG.maxAngularVelocity + 1e-6)
    }
  })

  it('大 dt 切成子步：100ms 一步与 10×10ms 结果相差 < 1 DIP', () => {
    const start = motion()
    const target = { x: 120, y: 80 }
    const oneStep = integrateToward(start, target, 100, CONFIG)
    let manySteps = start
    for (let index = 0; index < 10; index += 1) manySteps = integrateToward(manySteps, target, 10, CONFIG)
    const diff = Math.hypot(oneStep.x - manySteps.x, oneStep.y - manySteps.y)
    assert.ok(diff < 1, `100ms 一步 vs 10×10ms 位置差 ${diff} 应 < 1 DIP`)
  })

  it('500ms 大 dt（挂起恢复）切子步后与 50×10ms 结果相差 < 1 DIP', () => {
    const start = motion()
    const target = { x: 200, y: 120 }
    const giant = integrateToward(start, target, 500, CONFIG)
    let manySteps = start
    for (let index = 0; index < 50; index += 1) manySteps = integrateToward(manySteps, target, 10, CONFIG)
    const diff = Math.hypot(giant.x - manySteps.x, giant.y - manySteps.y)
    assert.ok(diff < 1, `500ms 一步 vs 50×10ms 位置差 ${diff} 应 < 1 DIP`)
    assert.ok(Number.isFinite(giant.x) && Number.isFinite(giant.y))
  })

  it('dtMs 为 0/负数/NaN、目标为 NaN 时原样返回（不改速度）', () => {
    const state = motion(1, 2, 3, 4, 0.5)
    assert.deepEqual(integrateToward(state, { x: 100, y: 100 }, 0, CONFIG), state)
    assert.deepEqual(integrateToward(state, { x: 100, y: 100 }, -16, CONFIG), state)
    assert.deepEqual(integrateToward(state, { x: 100, y: 100 }, Number.NaN, CONFIG), state)
    assert.deepEqual(integrateToward(state, { x: Number.NaN, y: 0 }, 16, CONFIG), state)
  })

  it('一段极长的 dt 不会卡死，且结果有界', () => {
    const result = integrateToward(motion(), { x: 500, y: 0 }, 60_000, CONFIG)
    assert.ok(Number.isFinite(result.x) && Number.isFinite(result.y))
    assert.ok(speedOf(result) <= CONFIG.maxSpeedDipPerSec + 1e-6)
    // 总时长被 1000ms 上限截断：位移不会超过 maxSpeed·1s。
    assert.ok(Math.abs(result.x) <= CONFIG.maxSpeedDipPerSec * 1.05)
  })
})

describe('integrateFree 自由滑行（惯性/抛出）', () => {
  it('阻尼使自由滑行最终停下：10 秒后速度 ≈ 0', () => {
    let state = motion(0, 0, 400, -200)
    for (let index = 0; index < 100; index += 1) state = integrateFree(state, 100, CONFIG)
    assert.ok(speedOf(state) < 0.01, `10 秒后速度应接近 0，实际 ${speedOf(state)}`)
    assert.ok(Number.isFinite(state.x) && Number.isFinite(state.y))
    assert.ok(state.x > 0 && state.y < 0, '滑行方向应与初速度一致')
  })

  it('自由滑行的阻尼与子步切分无关：100ms 一步与 10×10ms 几乎一致', () => {
    const start = motion(0, 0, 500, 250)
    const oneStep = integrateFree(start, 100, CONFIG)
    let manySteps = start
    for (let index = 0; index < 10; index += 1) manySteps = integrateFree(manySteps, 10, CONFIG)
    const diff = Math.hypot(oneStep.x - manySteps.x, oneStep.y - manySteps.y)
    assert.ok(diff < 0.01, `自由滑行结构差分 ${diff} 应接近 0（指数阻尼半群性质）`)
  })

  it('初始速度超过上限时被立即裁剪，角速度同样有界', () => {
    const result = integrateFree(motion(0, 0, 100_000, -100_000, 99), 16, CONFIG)
    assert.ok(speedOf(result) <= CONFIG.maxSpeedDipPerSec + 1e-6, `速度应被裁剪：${speedOf(result)}`)
    assert.ok(Math.abs(result.angularVelocity) <= CONFIG.maxAngularVelocity + 1e-6)
  })

  it('dtMs 为 0/NaN 时原样返回', () => {
    const state = motion(0, 0, 100, 50, 1)
    assert.deepEqual(integrateFree(state, 0, CONFIG), state)
    assert.deepEqual(integrateFree(state, Number.NaN, CONFIG), state)
  })
})

describe('estimateThrowVelocity 抛出速度估算', () => {
  it('按最近窗口内的平均速度估算，并按速度上限裁剪', () => {
    const samples = Array.from({ length: 11 }, (_, index) => ({
      x: index * 3,
      y: 0,
      tMs: index * 16,
    }))
    const velocity = estimateThrowVelocity(samples, CONFIG)
    // 3 DIP / 16ms ≈ 187.5 DIP/s，方向为 +x。
    assert.ok(Math.abs(velocity.vx - 187.5) < 1, `vx 期望约 187.5，实际 ${velocity.vx}`)
    assert.ok(Math.abs(velocity.vy) < 1e-9)

    // 手速极快时被 maxSpeed 裁剪，不能变成炮弹。
    const fast = [
      { x: 0, y: 0, tMs: 0 },
      { x: 400, y: 0, tMs: 16 },
    ]
    const clamped = estimateThrowVelocity(fast, CONFIG)
    assert.ok(Math.abs(clamped.vx) <= CONFIG.maxSpeedDipPerSec + 1e-9)
  })

  it('样本不足或时间基线为 0 时返回零速度', () => {
    assert.deepEqual(estimateThrowVelocity([], CONFIG), { vx: 0, vy: 0 })
    assert.deepEqual(estimateThrowVelocity([{ x: 0, y: 0, tMs: 10 }], CONFIG), { vx: 0, vy: 0 })
    assert.deepEqual(
      estimateThrowVelocity([{ x: 0, y: 0, tMs: 10 }, { x: 5, y: 5, tMs: 10 }], CONFIG),
      { vx: 0, vy: 0 },
    )
  })

  it('只看最近 120ms：很久以前的大位移不参与估算', () => {
    const samples = [
      { x: -500, y: 0, tMs: 0 },
      { x: 0, y: 0, tMs: 500 },
      { x: 30, y: 0, tMs: 516 },
    ]
    const velocity = estimateThrowVelocity(samples, CONFIG)
    // 只取 t=500 与 t=516：30 DIP / 16ms = 1875 → 裁剪到 900。
    assert.ok(Math.abs(velocity.vx - CONFIG.maxSpeedDipPerSec) < 1, `vx 期望 900，实际 ${velocity.vx}`)
  })

  it('忽略 NaN 采样，不产生 NaN 速度', () => {
    const samples = [
      { x: Number.NaN, y: 0, tMs: 0 },
      { x: 0, y: 0, tMs: 16 },
      { x: 10, y: 0, tMs: 32 },
    ]
    const velocity = estimateThrowVelocity(samples, CONFIG)
    assert.ok(Number.isFinite(velocity.vx) && Number.isFinite(velocity.vy))
    assert.ok(velocity.vx > 0)
  })
})

describe('clampToStage 活动区夹取', () => {
  const stage: StageRect = { x: 0, y: 0, width: 320, height: 336 }
  const radius = 44

  it('四边都正确夹取，并把半径扣进边界', () => {
    assert.deepEqual(clampToStage({ x: -100, y: 100 }, stage, radius), { x: 44, y: 100, hitX: true, hitY: false })
    assert.deepEqual(clampToStage({ x: 1000, y: 100 }, stage, radius), { x: 276, y: 100, hitX: true, hitY: false })
    assert.deepEqual(clampToStage({ x: 100, y: -100 }, stage, radius), { x: 100, y: 44, hitX: false, hitY: true })
    assert.deepEqual(clampToStage({ x: 100, y: 1000 }, stage, radius), { x: 100, y: 292, hitX: false, hitY: true })
    // 角点同时命中两轴。
    assert.deepEqual(clampToStage({ x: -1, y: -1 }, stage, radius), { x: 44, y: 44, hitX: true, hitY: true })
  })

  it('活动区内不标记撞墙', () => {
    assert.deepEqual(clampToStage({ x: 160, y: 168 }, stage, radius), { x: 160, y: 168, hitX: false, hitY: false })
    // 恰好在边界上也不算撞墙（避免贴着墙时每帧触发挤压）。
    assert.deepEqual(clampToStage({ x: 44, y: 168 }, stage, radius), { x: 44, y: 168, hitX: false, hitY: false })
  })

  it('负坐标活动区同样正确（副屏/多屏拼接常见的负原点）', () => {
    const negative: StageRect = { x: -200, y: -100, width: 300, height: 200 }
    assert.deepEqual(clampToStage({ x: -1000, y: 0 }, negative, 10), { x: -190, y: 0, hitX: true, hitY: false })
    assert.deepEqual(clampToStage({ x: 0, y: 0 }, negative, 10), { x: 0, y: 0, hitX: false, hitY: false })
    assert.deepEqual(clampToStage({ x: 0, y: 1000 }, negative, 10), { x: 0, y: 90, hitX: false, hitY: true })
  })

  it('非有限坐标返回中心且不算撞墙', () => {
    const clamped = clampToStage({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, stage, radius)
    assert.deepEqual(clamped, { x: 160, y: 168, hitX: false, hitY: false })
  })

  it('活动区比角色还小时退化到中心，不产生 NaN 或来回跳', () => {
    const tiny: StageRect = { x: 0, y: 0, width: 10, height: 10 }
    const first = clampToStage({ x: -50, y: 50 }, tiny, 44)
    assert.deepEqual(first, { x: 5, y: 5, hitX: true, hitY: true })
    const second = clampToStage({ x: 1000, y: -1000 }, tiny, 44)
    assert.deepEqual(second, { x: 5, y: 5, hitX: true, hitY: true })
  })
})

describe('bounceVelocity 撞墙反弹', () => {
  it('撞 x 轴墙时 vx 反向并按 restitution 衰减，vy 不变', () => {
    const bounced = bounceVelocity(motion(0, 0, 100, 50, 2), { hitX: true, hitY: false })
    assert.ok(Math.abs(bounced.vx - -45) < 1e-9, `vx 期望 -45，实际 ${bounced.vx}`)
    assert.equal(bounced.vy, 50)
    // 角速度反向衰减，避免撞墙后原地空转。
    assert.ok(Math.abs(bounced.angularVelocity - -0.9) < 1e-9)
  })

  it('双轴同时碰撞时两轴都反向', () => {
    const bounced = bounceVelocity(motion(0, 0, 100, 80, 1), { hitX: true, hitY: true }, 0.8)
    assert.ok(Math.abs(bounced.vx - -80) < 1e-9)
    assert.ok(Math.abs(bounced.vy - -64) < 1e-9)
  })

  it('未撞墙时速度原样保留；restitution 被夹在 0–1', () => {
    const state = motion(1, 2, 3, 4, 5)
    assert.deepEqual(bounceVelocity(state, { hitX: false, hitY: false }), state)
    const full = bounceVelocity(state, { hitX: true, hitY: false }, 10)
    assert.ok(Math.abs(full.vx - -3) < 1e-9, 'restitution>1 应夹到 1')
    const dead = bounceVelocity(state, { hitX: true, hitY: false }, -5)
    assert.equal(dead.vx, 0, 'restitution<0 应夹到 0')
  })
})

describe('dockingPoint 停靠点', () => {
  const stage: StageRect = { x: 0, y: 0, width: 320, height: 336 }
  const radius = 44
  const slots: readonly DockingSlot[] = ['left', 'right', 'center', 'bottom', 'top']

  it('五个槽位都在活动区内（扣掉半径后），且互不相同', () => {
    const points = slots.map(slot => dockingPoint(stage, radius, slot))
    for (const point of points) {
      const clamped = clampToStage(point, stage, radius)
      assert.deepEqual(
        { x: clamped.x, y: clamped.y },
        { x: point.x, y: point.y },
        `停靠点 ${JSON.stringify(point)} 应已在活动区内`,
      )
      assert.equal(clamped.hitX || clamped.hitY, false)
    }
    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) {
        const distance = Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y)
        assert.ok(distance > 1, `${slots[i]} 与 ${slots[j]} 停靠点重合`)
      }
    }
    // 约定：y 向下增大，bottom 必须是 y 最大、top 最小。
    assert.ok(dockingPoint(stage, radius, 'bottom').y > dockingPoint(stage, radius, 'top').y)
    assert.ok(dockingPoint(stage, radius, 'right').x > dockingPoint(stage, radius, 'left').x)
  })

  it('负坐标活动区的停靠点仍在区内', () => {
    const negative: StageRect = { x: -200, y: -100, width: 300, height: 200 }
    for (const slot of slots) {
      const point = dockingPoint(negative, 10, slot)
      // 活动区 x ∈ [-200, 100]，扣掉半径 10 后中心可用 x ∈ [-190, 90]。
      assert.ok(point.x >= -190 && point.x <= 90, `${slot}.x=${point.x} 越界`)
      assert.ok(point.y >= -90 && point.y <= 90, `${slot}.y=${point.y} 越界`)
    }
  })
})

describe('resolvePhysicsConfig 参数兜底', () => {
  it('坏值逐项回退默认，不产生 NaN/0 参数', () => {
    const resolved = resolvePhysicsConfig({
      maxSpeedDipPerSec: Number.NaN,
      maxAccelDipPerSec2: -1,
      linearDampingPerSec: Number.POSITIVE_INFINITY,
      maxStepMs: 0,
    })
    assert.ok(Number.isFinite(resolved.maxSpeedDipPerSec) && resolved.maxSpeedDipPerSec > 0)
    assert.ok(Number.isFinite(resolved.maxAccelDipPerSec2) && resolved.maxAccelDipPerSec2 > 0)
    assert.ok(Number.isFinite(resolved.linearDampingPerSec))
    assert.ok(resolved.maxStepMs > 0)
    // 未传字段保持默认。
    assert.equal(resolved.angularDampingPerSec, DEFAULT_PHYSICS_CONFIG.angularDampingPerSec)
  })
})
