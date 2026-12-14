// 固定步长模拟时钟的确定性测试（SPECIFICATION 第 7 章 / 第 20 章）。
//
// 这里要钉住的是"倍速与追赶不会改变模拟语义"：
//   - 模拟时间只按 tickIntervalMs 的整数倍前进，倍速只改变多久走到下一步；
//   - 长挂起后单次推进有上限，多余步数被丢弃而不是疯狂补帧；
//   - 墙钟回跳、暂停都不产生负 delta，也不减少 simTimeMs。
// 所有用例都不依赖真实等待：时间由 advanceTo 的参数与注入的 now() 完全驱动。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_SIMULATION_CLOCK_CONFIG,
  SimulationClock,
  type SimulationClockConfig,
} from '../../../electron/main/services/clock/simulation-clock.js'

/** 记录当前墙钟的可控时钟；set() 只改这个对象的内部值。 */
function controllableClock(start: number): { now: () => number; set: (next: number) => void } {
  const holder = { value: start }
  return {
    now: () => holder.value,
    set: (next: number) => { holder.value = next },
  }
}

describe('SimulationClock 固定步长', () => {
  it('首次调用只建立基准，不产出步', () => {
    const clock = new SimulationClock()
    assert.deepEqual(clock.advanceTo(0), [])
    assert.equal(clock.stepIndex, 0)
    assert.equal(clock.simTimeMs, 0)
  })

  it('只在整步边界产出，不足一步的真实时间累积到下一次', () => {
    const clock = new SimulationClock()
    clock.advanceTo(0)
    assert.deepEqual(clock.advanceTo(999), [])

    const ticks = clock.advanceTo(1000)
    assert.equal(ticks.length, 1)
    assert.deepEqual(ticks[0], {
      stepIndex: 1,
      simTimeMs: 1000,
      deltaMs: 1000,
      realDeltaMs: 1000,
    })
    assert.equal(clock.simTimeMs, 1000)
    assert.equal(clock.stepIndex, 1)
  })

  it('不足一步的余量跨调用累积，不会为凑整改变步长', () => {
    const clock = new SimulationClock()
    clock.advanceTo(0)
    assert.equal(clock.advanceTo(400).length, 0)
    // 400 + 1200 = 1600 → 只走 1 步，余 600
    assert.equal(clock.advanceTo(1600).length, 1)
    assert.equal(clock.simTimeMs, 1000)
    // 600 + 400 = 1000 → 再走 1 步
    assert.equal(clock.advanceTo(2000).length, 1)
    assert.equal(clock.simTimeMs, 2000)
    assert.equal(clock.droppedSteps, 0)
  })

  it('步长与倍速可配置（tickIntervalMs 250 / timeScale 2）', () => {
    const clock = new SimulationClock({ tickIntervalMs: 250, timeScale: 2, maxCatchUpSteps: 100 })
    assert.equal(clock.stepRealMs, 125)
    clock.advanceTo(0)
    const ticks = clock.advanceTo(1000)
    assert.equal(ticks.length, 8)
    assert.equal(ticks[0]?.simTimeMs, 250)
    assert.equal(ticks[7]?.simTimeMs, 2000)
    assert.equal(clock.simTimeMs, 2000)
    for (const tick of ticks) assert.equal(tick.deltaMs, 250)
  })

  it('返回的每个 TickContext 都被冻结，模拟时间不变式成立', () => {
    const clock = new SimulationClock({ timeScale: 10, maxCatchUpSteps: 100 })
    clock.advanceTo(0)
    const ticks = clock.advanceTo(500)
    assert.equal(ticks.length, 5)
    for (const tick of ticks) {
      assert.equal(Object.isFrozen(tick), true)
      assert.equal(tick.simTimeMs, tick.stepIndex * 1000)
      assert.equal(tick.deltaMs, 1000)
      assert.equal(tick.realDeltaMs, 100)
    }
  })
})

describe('SimulationClock 时间倍速', () => {
  it('倍速 1 / 10 / 60 的步数是真实 1 秒 × timeScale，模拟时间与倍速无关', () => {
    const cases: ReadonlyArray<readonly [number, number]> = [[1, 1], [10, 10], [60, 60]]
    for (const [timeScale, expectedSteps] of cases) {
      const clock = new SimulationClock({ timeScale, maxCatchUpSteps: 100 })
      clock.advanceTo(0)
      const ticks = clock.advanceTo(1000)
      assert.equal(ticks.length, expectedSteps, `timeScale=${timeScale} 的步数`)
      assert.equal(clock.stepIndex, expectedSteps)
      assert.equal(clock.simTimeMs, expectedSteps * 1000)
      // 每步的模拟增量恒为 tickIntervalMs；真实增量 = 1000 / timeScale。
      for (const tick of ticks) {
        assert.equal(tick.deltaMs, 1000)
        assert.equal(tick.realDeltaMs, 1000 / timeScale)
      }
      assert.equal(clock.droppedSteps, 0)
    }
  })

  it('切换倍速不回溯已推进的模拟时间，之后的真实时间按新倍速结算', () => {
    const clock = new SimulationClock({ maxCatchUpSteps: 100 })
    clock.advanceTo(0)
    assert.equal(clock.advanceTo(1000).length, 1)
    assert.equal(clock.simTimeMs, 1000)

    clock.setTimeScale(10)
    assert.equal(clock.simTimeMs, 1000)
    assert.equal(clock.stepIndex, 1)
    assert.equal(clock.stepRealMs, 100)
    assert.equal(clock.config.timeScale, 10)

    // 500ms 真实时间、步长 100ms → 5 步。
    assert.equal(clock.advanceTo(1500).length, 5)
    assert.equal(clock.simTimeMs, 6000)
  })

  it('换速不会把旧倍速下攒的余量按新倍速放大成突发补帧', () => {
    const clock = new SimulationClock({ maxCatchUpSteps: 100 })
    clock.advanceTo(0)
    // 1 倍速下累积 500ms 真实时间 = 500ms 模拟时间（不足一步）。
    clock.advanceTo(500)
    assert.equal(clock.stepIndex, 0)
    clock.setTimeScale(10)
    // 若在真实时间域记账，这 500ms 会在 10 倍速下变成 5 步突发；按模拟时间记账则为 0 步。
    assert.deepEqual(clock.advanceTo(500), [])
    assert.equal(clock.stepIndex, 0)
    // 之后每 100ms 真实时间推进一步。
    assert.equal(clock.advanceTo(600).length, 1)
    assert.equal(clock.simTimeMs, 1000)
  })
})

describe('SimulationClock 追赶上限与丢弃', () => {
  it('长挂起后单次最多走 maxCatchUpSteps 步，其余丢弃并计入 droppedSteps', () => {
    const clock = new SimulationClock({ maxCatchUpSteps: 5 })
    clock.advanceTo(0)
    const ticks = clock.advanceTo(60_000)
    assert.equal(ticks.length, 5)
    assert.deepEqual(ticks.map(tick => tick.stepIndex), [1, 2, 3, 4, 5])
    assert.equal(clock.simTimeMs, 5000)
    assert.equal(clock.droppedSteps, 55)
    // 被丢弃的时间不会在下一次调用里重新冒出来（否则就是无限追赶）。
    assert.deepEqual(clock.advanceTo(60_000), [])
    assert.equal(clock.droppedSteps, 55)
    assert.equal(clock.simTimeMs, 5000)
  })

  it('逐步推进时不会产生丢弃', () => {
    const clock = new SimulationClock()
    clock.advanceTo(0)
    for (let index = 1; index <= 20; index += 1) {
      assert.equal(clock.advanceTo(index * 1000).length, 1)
    }
    assert.equal(clock.stepIndex, 20)
    assert.equal(clock.droppedSteps, 0)
  })
})

describe('SimulationClock 单调性', () => {
  it('墙钟回跳不产生负 delta、不减少 simTimeMs，只记 clockRegressions', () => {
    const clock = new SimulationClock()
    clock.advanceTo(0)
    assert.equal(clock.advanceTo(1000).length, 1)
    const before = clock.simTimeMs
    const stepsBefore = clock.stepIndex

    assert.deepEqual(clock.advanceTo(400), [])
    assert.equal(clock.clockRegressions, 1)
    assert.equal(clock.simTimeMs, before)
    assert.equal(clock.stepIndex, stepsBefore)

    // 回跳后基准被改到新时刻，后续推进恢复正常（不会每次调用都判回退）。
    assert.equal(clock.advanceTo(1400).length, 1)
    assert.equal(clock.simTimeMs, 2000)
    assert.equal(clock.clockRegressions, 1)
  })

  it('同一时刻重复调用不产出步', () => {
    const clock = new SimulationClock()
    clock.advanceTo(0)
    assert.equal(clock.advanceTo(1000).length, 1)
    assert.deepEqual(clock.advanceTo(1000), [])
    assert.deepEqual(clock.advanceTo(1000), [])
    assert.equal(clock.clockRegressions, 0)
  })
})

describe('SimulationClock 暂停与恢复', () => {
  it('暂停期间返回空数组且不补暂停时长', () => {
    const clock = new SimulationClock()
    clock.advanceTo(0)
    clock.pause()
    assert.equal(clock.paused, true)
    assert.deepEqual(clock.advanceTo(5000), [])
    assert.deepEqual(clock.advanceTo(10_000), [])
    assert.equal(clock.simTimeMs, 0)

    clock.resume()
    assert.equal(clock.paused, false)
    // 恢复后的第一次调用只重建基准，不把暂停的 10 秒补成 10 步。
    assert.deepEqual(clock.advanceTo(10_000), [])
    assert.equal(clock.advanceTo(11_000).length, 1)
    assert.equal(clock.simTimeMs, 1000)
    assert.equal(clock.droppedSteps, 0)
  })

  it('暂停会丢弃不足一步的余量，恢复后不跨暂停累积', () => {
    const clock = new SimulationClock()
    clock.advanceTo(0)
    clock.advanceTo(500)
    clock.pause()
    clock.resume()
    assert.deepEqual(clock.advanceTo(1500), [])
    // 恢复后从 1500 重新起算：暂停前的 500ms 余量与暂停期间的 1000ms 都不算数。
    assert.equal(clock.advanceTo(2000).length, 0)
    assert.equal(clock.advanceTo(2500).length, 1)
    assert.equal(clock.simTimeMs, 1000)
  })
})

describe('SimulationClock 确定性', () => {
  it('相同输入序列得到相同输出（含丢弃与回退计数）', () => {
    const script: readonly number[] = [0, 250, 1000, 1400, 5000, 15_000, 16_000, 16_250]
    const config: Partial<SimulationClockConfig> = { timeScale: 10, maxCatchUpSteps: 20 }
    const left = new SimulationClock(config)
    const right = new SimulationClock(config)
    const leftRuns = script.map(at => left.advanceTo(at))
    const rightRuns = script.map(at => right.advanceTo(at))
    assert.deepEqual(leftRuns, rightRuns)
    assert.equal(left.simTimeMs, right.simTimeMs)
    assert.equal(left.stepIndex, right.stepIndex)
    assert.equal(left.droppedSteps, right.droppedSteps)
    assert.equal(left.clockRegressions, right.clockRegressions)
  })

  it('advance() 使用注入墙钟，等价于 advanceTo(now())', () => {
    const left = controllableClock(0)
    const right = controllableClock(0)
    const viaAdvance = new SimulationClock({}, left.now)
    const viaAdvanceTo = new SimulationClock({}, right.now)
    assert.deepEqual(viaAdvance.advance(), [])
    assert.deepEqual(viaAdvanceTo.advanceTo(0), [])

    left.set(1000)
    right.set(1000)
    const advanceTicks = viaAdvance.advance()
    const advanceToTicks = viaAdvanceTo.advanceTo(1000)
    assert.deepEqual(advanceTicks, advanceToTicks)
    assert.equal(advanceTicks.length, 1)
    assert.equal(viaAdvance.stepIndex, 1)
    assert.equal(viaAdvance.simTimeMs, 1000)
  })
})

describe('SimulationClock 非法参数', () => {
  it('构造参数非法时抛 RangeError', () => {
    assert.throws(() => new SimulationClock({ tickIntervalMs: 0 }), RangeError)
    assert.throws(() => new SimulationClock({ tickIntervalMs: -1 }), RangeError)
    assert.throws(() => new SimulationClock({ tickIntervalMs: Number.NaN }), RangeError)
    assert.throws(() => new SimulationClock({ timeScale: 0 }), RangeError)
    assert.throws(() => new SimulationClock({ timeScale: -3 }), RangeError)
    assert.throws(() => new SimulationClock({ timeScale: Number.POSITIVE_INFINITY }), RangeError)
    assert.throws(() => new SimulationClock({ maxCatchUpSteps: 0 }), RangeError)
    assert.throws(() => new SimulationClock({ maxCatchUpSteps: 2.5 }), RangeError)
  })

  it('setTimeScale 非法值抛错且不改变当前倍速', () => {
    const clock = new SimulationClock()
    clock.advanceTo(0)
    assert.equal(clock.advanceTo(1000).length, 1)
    assert.throws(() => clock.setTimeScale(0), RangeError)
    assert.throws(() => clock.setTimeScale(Number.NaN), RangeError)
    assert.throws(() => clock.setTimeScale(-1), RangeError)
    assert.equal(clock.config.timeScale, DEFAULT_SIMULATION_CLOCK_CONFIG.timeScale)
    // 倍速没变：真实 1 秒仍然只推进一步。
    assert.equal(clock.advanceTo(2000).length, 1)
  })

  it('advanceTo 的墙钟参数必须是有限数', () => {
    const clock = new SimulationClock()
    assert.throws(() => clock.advanceTo(Number.NaN), RangeError)
    assert.throws(() => clock.advanceTo(Number.POSITIVE_INFINITY), RangeError)
    assert.throws(() => clock.advanceTo(Number.NEGATIVE_INFINITY), RangeError)
  })

  it('默认配置符合规格（1000ms / 1x / 上限 5 步）', () => {
    assert.deepEqual(DEFAULT_SIMULATION_CLOCK_CONFIG, {
      tickIntervalMs: 1000,
      timeScale: 1,
      maxCatchUpSteps: 5,
    })
    const clock = new SimulationClock()
    assert.deepEqual(clock.config, DEFAULT_SIMULATION_CLOCK_CONFIG)
    assert.equal(clock.stepRealMs, 1000)
  })
})
