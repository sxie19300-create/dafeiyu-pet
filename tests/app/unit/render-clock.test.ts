// 渲染节流（Render Clock）的确定性测试（SPECIFICATION 7.1 / 17 章）。
//
// 这里不用真实 rAF：用"伪 rAF 时间戳序列"驱动 RenderClock，把三档降帧与跳帧
// 变成纯数学断言。要钉住的东西：
//   - 三档判定：拖动/交互 60、运动 30、静止 18；
//   - 静止确实跳帧（否则空闲 CPU 目标 <2% 不可能达成）；
//   - dtMs 是"距上次真实渲染"的实际间隔（跳帧期间累加），动画不能按帧率假设 dt；
//   - 时钟回跳不产生负 dt、档位不抖动；
//   - 统计自洽：framesRendered + framesSkipped = tick 次数。
//
// 关于 18 FPS 在 60Hz rAF 上的量化：目标间隔 55.6ms 落在 50ms(20FPS) 与 66.7ms(15FPS)
// 之间，严格"到点才画"只能取 66.7ms，即 15 FPS。这是有意选择（宁可少画，不超帧率），
// 因此断言取区间而不是精确等于 18。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_RENDER_CLOCK_CONFIG,
  RenderClock,
  type RenderClockInput,
  type RenderTick,
} from '../../../src/renderer/render-clock.js'

/** 一次 tick 的输入模板；只覆盖需要变化的字段。 */
function input(overrides: Partial<RenderClockInput> = {}): RenderClockInput {
  return {
    nowMs: 0,
    targetX: 0,
    targetY: 0,
    lastInteractionAtMs: Number.NEGATIVE_INFINITY,
    forcedActive: false,
    ...overrides,
  }
}

type Scenario = Readonly<{
  ticks: RenderTick[]
  rendered: number
  skipped: number
}>

/** 以 60Hz 伪 rAF 跑 seconds 秒；targetFor 返回该 tick 的目标位置。 */
function runRaf(
  clock: RenderClock,
  seconds: number,
  targetFor: (index: number) => Readonly<{ x: number; y: number }>,
  options: Readonly<{ lastInteractionAtMs?: number; forcedActive?: boolean }> = {},
): Scenario {
  const tickCount = Math.round(seconds * 60)
  const ticks: RenderTick[] = []
  for (let index = 0; index <= tickCount; index += 1) {
    const nowMs = (index * 1000) / 60
    const target = targetFor(index)
    ticks.push(
      clock.tick(
        input({
          nowMs,
          targetX: target.x,
          targetY: target.y,
          lastInteractionAtMs: options.lastInteractionAtMs ?? Number.NEGATIVE_INFINITY,
          forcedActive: options.forcedActive ?? false,
        }),
      ),
    )
  }
  return {
    ticks,
    rendered: ticks.filter(tick => tick.shouldRender).length,
    skipped: ticks.filter(tick => !tick.shouldRender).length,
  }
}

describe('RenderClock 档位判定', () => {
  it('默认配置与 app.ts 现有三档一致（18/30/60 + 0.35 DIP + 400ms）', () => {
    assert.deepEqual(DEFAULT_RENDER_CLOCK_CONFIG, {
      sleepFps: 6,
      idleFps: 18,
      motionFps: 30,
      activeFps: 60,
      motionEpsilonDip: 0.35,
      activeWindowMs: 400,
    })
    assert.deepEqual(new RenderClock().config, DEFAULT_RENDER_CLOCK_CONFIG)
  })

  it('静止（无交互、无位移）→ idle / 18 FPS', () => {
    const clock = new RenderClock()
    const tick = clock.tick(input({ nowMs: 5000 }))
    assert.equal(tick.tier, 'idle')
    assert.equal(tick.targetFps, 18)
    assert.equal(clock.tier, 'idle')
  })

  it('最近交互窗口内（lastInteractionAtMs 在 400ms 内）→ active / 60 FPS', () => {
    const clock = new RenderClock()
    const tick = clock.tick(input({ nowMs: 5000, lastInteractionAtMs: 4700 }))
    assert.equal(tick.tier, 'active')
    assert.equal(tick.targetFps, 60)
    // 边界：正好 400ms 仍算活跃（<= 而不是 <）。
    const boundary = new RenderClock().tick(input({ nowMs: 5000, lastInteractionAtMs: 4600 }))
    assert.equal(boundary.tier, 'active')
    // 超过窗口且没动 → 回到 idle。
    const expired = new RenderClock().tick(input({ nowMs: 5000, lastInteractionAtMs: 4599 }))
    assert.equal(expired.tier, 'idle')
  })

  it('forcedActive（拖动/输入）→ active，即使没有任何位移', () => {
    const clock = new RenderClock()
    const tick = clock.tick(input({ nowMs: 5000, forcedActive: true }))
    assert.equal(tick.tier, 'active')
    assert.equal(tick.targetFps, 60)
    assert.equal(tick.shouldRender, true, '首帧必须渲染')
  })

  it('逐 tick 目标位移超过 motionEpsilonDip → motion / 30 FPS', () => {
    const clock = new RenderClock({ motionEpsilonDip: 1 })
    // 首 tick 没有上一帧目标，按静止处理。
    assert.equal(clock.tick(input({ nowMs: 0, targetX: 0, targetY: 0 })).tier, 'idle')
    // 位移正好 1 DIP 不算运动（严格大于才判 motion）。
    assert.equal(clock.tick(input({ nowMs: 16, targetX: 1, targetY: 0 })).tier, 'idle')
    // 1.5 DIP > 1 → motion。
    const moving = clock.tick(input({ nowMs: 32, targetX: 2.5, targetY: 0 }))
    assert.equal(moving.tier, 'motion')
    assert.equal(moving.targetFps, 30)
    // 目标停住 → 下一 tick 立刻回到 idle（位移判据，不是"剩余差距"）。
    assert.equal(clock.tick(input({ nowMs: 48, targetX: 2.5, targetY: 0 })).tier, 'idle')
  })
})

describe('RenderClock 跳帧与帧率', () => {
  it('静止 1 秒内确实跳帧：渲染帧数 ≈ idleFps（60Hz rAF 量化为 15–18）', () => {
    const clock = new RenderClock()
    const scenario = runRaf(clock, 1, () => ({ x: 0, y: 0 }))
    assert.ok(scenario.skipped > 0, '静止时必须跳帧，否则空闲 CPU 目标无法达成')
    assert.ok(
      scenario.rendered >= 15 && scenario.rendered <= 18,
      `静止 1 秒渲染帧数应在 15–18（18 FPS 在 60Hz rAF 上的量化结果），实际 ${scenario.rendered}`,
    )
    // 统计必须自洽：每一帧 tick 要么渲染要么跳过。
    assert.equal(scenario.rendered + scenario.skipped, scenario.ticks.length)
    assert.equal(clock.framesRendered, scenario.rendered)
    assert.equal(clock.framesSkipped, scenario.skipped)
  })

  it('拖动（forcedActive）1 秒内约 60 FPS', () => {
    const clock = new RenderClock()
    const scenario = runRaf(clock, 1, () => ({ x: 0, y: 0 }), { forcedActive: true })
    assert.ok(
      scenario.rendered >= 59,
      `活跃档应几乎每帧都画，实际 ${scenario.rendered}/${scenario.ticks.length}`,
    )
    assert.ok(scenario.skipped <= 2)
  })

  it('持续运动 1 秒内约 30 FPS', () => {
    const clock = new RenderClock()
    // 每 tick 移动 2 DIP/帧（≈120 DIP/s），远大于 0.35 的判据。
    const scenario = runRaf(clock, 1, index => ({ x: index * 2, y: 0 }))
    assert.ok(
      scenario.rendered >= 29 && scenario.rendered <= 32,
      `运动档 1 秒应渲染约 30 帧，实际 ${scenario.rendered}`,
    )
  })

  it('三档的渲染帧率关系：idle < motion < active', () => {
    const idle = runRaf(new RenderClock(), 1, () => ({ x: 0, y: 0 })).rendered
    const motion = runRaf(new RenderClock(), 1, index => ({ x: index * 2, y: 0 })).rendered
    const active = runRaf(new RenderClock(), 1, () => ({ x: 0, y: 0 }), { forcedActive: true }).rendered
    assert.ok(idle < motion, `idle(${idle}) 必须低于 motion(${motion})`)
    assert.ok(motion < active, `motion(${motion}) 必须低于 active(${active})`)
  })
})

describe('RenderClock dtMs 语义', () => {
  it('dtMs 是实际渲染间隔（跳帧期间累加），不是 1000/fps 假设值', () => {
    const clock = new RenderClock()
    const first = clock.tick(input({ nowMs: 0, forcedActive: true }))
    assert.equal(first.shouldRender, true)
    assert.equal(first.dtMs, 0, '首帧没有历史间隔')

    const second = clock.tick(input({ nowMs: 20, forcedActive: true }))
    assert.equal(second.shouldRender, true)
    assert.equal(second.dtMs, 20, '第二帧 dt 就是真实间隔 20ms')

    // 15ms 后还不到 active 档 16.7ms 的最小间隔 → 跳过；
    // dt 返回"距上次真实渲染（20ms）的累计间隔"= 15ms，而不是 1000/60。
    const skipped = clock.tick(input({ nowMs: 35, forcedActive: true }))
    assert.equal(skipped.shouldRender, false)
    assert.equal(skipped.dtMs, 15)
    assert.equal(skipped.droppedFrames, 1)

    // 50ms 时累计 30ms 已到点 → 渲染，dt 是真实累计值而不是 16.7ms。
    const rendered = clock.tick(input({ nowMs: 50, forcedActive: true }))
    assert.equal(rendered.shouldRender, true)
    assert.equal(rendered.dtMs, 30)
    assert.equal(rendered.droppedFrames, 1, '本次渲染前跳过了 1 帧')
  })

  it('长挂起后 dtMs 有限且不超过 1000ms', () => {
    const clock = new RenderClock()
    clock.tick(input({ nowMs: 0, forcedActive: true }))
    const resumed = clock.tick(input({ nowMs: 60_000, forcedActive: true }))
    assert.equal(resumed.shouldRender, true)
    assert.equal(resumed.dtMs, 1000, 'dt 必须有上限，避免动画一次跳太远')
    assert.ok(Number.isFinite(resumed.dtMs))
  })

  it('droppedFrames 记录本轮连续跳帧数，渲染后清零', () => {
    const clock = new RenderClock()
    const ticks = runRaf(clock, 0.2, () => ({ x: 0, y: 0 }))
    for (const tick of ticks.ticks) {
      assert.ok(tick.droppedFrames >= 0)
      assert.ok(Number.isInteger(tick.droppedFrames))
    }
    const rendered = ticks.ticks.filter(tick => tick.shouldRender)
    assert.ok(rendered.some(tick => tick.droppedFrames > 0), '静止档渲染帧应记录它之前跳过的帧')
  })
})

describe('RenderClock 时钟回跳与鲁棒性', () => {
  it('nowMs 变小不产生负 dt、档位不抖动、统计不暴涨', () => {
    const clock = new RenderClock()
    const ticks: RenderTick[] = []
    const sequence = [1000, 1300, 900, 1600, 1200, 1700]
    for (const nowMs of sequence) {
      ticks.push(clock.tick(input({ nowMs, forcedActive: true })))
    }
    for (const tick of ticks) {
      assert.ok(Number.isFinite(tick.dtMs), 'dtMs 必须有限')
      assert.ok(tick.dtMs >= 0, `dtMs 不能为负：${tick.dtMs}`)
      assert.equal(tick.dtMs <= 1000, true)
      assert.equal(tick.tier, 'active', '强制活跃档不应因时间回跳而抖动')
    }
    assert.equal(clock.framesRendered + clock.framesSkipped, ticks.length)
  })

  it('NaN / Infinity 输入不会破坏内部计数与 dt', () => {
    const clock = new RenderClock()
    const bad = clock.tick(
      input({
        nowMs: Number.NaN,
        targetX: Number.NaN,
        targetY: Number.POSITIVE_INFINITY,
        lastInteractionAtMs: Number.NaN,
      }),
    )
    assert.equal(bad.shouldRender, true, '首帧即使时间戳坏掉也必须建立基准并渲染')
    assert.ok(Number.isFinite(bad.dtMs))
    assert.equal(bad.tier, 'idle')

    const recovered = clock.tick(input({ nowMs: 16.7, forcedActive: true }))
    assert.equal(recovered.tier, 'active')
    assert.ok(Number.isFinite(recovered.dtMs))
    assert.equal(clock.framesRendered + clock.framesSkipped, 2)
  })

  it('reset 清空统计与时间基准', () => {
    const clock = new RenderClock()
    runRaf(clock, 0.5, () => ({ x: 0, y: 0 }))
    assert.ok(clock.framesRendered > 0)
    assert.ok(clock.framesSkipped > 0)

    clock.reset()
    assert.equal(clock.framesRendered, 0)
    assert.equal(clock.framesSkipped, 0)
    assert.equal(clock.tier, 'idle')

    // reset 后的第一帧重新从"首帧"开始：立刻渲染且 dt=0。
    const afterReset = clock.tick(input({ nowMs: 10, forcedActive: true }))
    assert.equal(afterReset.shouldRender, true)
    assert.equal(afterReset.dtMs, 0)
    assert.equal(afterReset.tier, 'active')
  })
})

describe('RenderClock 确定性', () => {
  it('同一输入序列产生同一输出序列（含计数与档位）', () => {
    const build = (): RenderClock => new RenderClock()
    const left = build()
    const right = build()
    const sequence: RenderClockInput[] = []
    for (let index = 0; index <= 120; index += 1) {
      sequence.push(
        input({
          nowMs: index * (1000 / 60),
          targetX: index % 30 === 0 ? index : index < 40 ? index * 2 : 0,
          targetY: index % 17 === 0 ? 1 : 0,
          lastInteractionAtMs: index === 20 ? index * (1000 / 60) : Number.NEGATIVE_INFINITY,
          forcedActive: index >= 50 && index <= 60,
        }),
      )
    }
    const leftTicks = sequence.map(value => left.tick(value))
    const rightTicks = sequence.map(value => right.tick(value))
    assert.deepEqual(leftTicks, rightTicks)
    assert.equal(left.framesRendered, right.framesRendered)
    assert.equal(left.framesSkipped, right.framesSkipped)
    assert.equal(left.framesRendered + left.framesSkipped, sequence.length)
  })

  it('自定义档位参数生效（idleFps=20 时静止 1 秒约 20 帧）', () => {
    const clock = new RenderClock({ idleFps: 20, motionFps: 40, activeFps: 60 })
    const scenario = runRaf(clock, 1, () => ({ x: 0, y: 0 }))
    assert.ok(
      scenario.rendered >= 19 && scenario.rendered <= 22,
      `idleFps=20 应渲染约 20 帧，实际 ${scenario.rendered}`,
    )
  })
})
