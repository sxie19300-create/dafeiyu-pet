// LifeEngine 的确定性单元测试（SPECIFICATION 8.1 / 8.2 / 8.4、7.3、2.2 强制架构规则）。
//
// 重点钉住四件事：
//   1. 需求变化的方向与幅度符合"每模拟小时多少点"的速率表（清醒 vs 睡眠）；
//   2. 昼夜节律只通过倍率影响速率，夜间变化慢于白天；
//   3. 一切输入都被夹在 bounds 内、单步有上限、非法输入退回上次快照而不是崩/NaN；
//   4. 确定性：同输入同输出（含 60 倍速语义的长跑），且模块不产生任何行为状态。
// 所有时间都由参数注入，不需要任何真实等待。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BehaviorState } from '../../../src/shared/contracts.js'
import {
  DEFAULT_CIRCADIAN,
  DEFAULT_LIFE_CONFIG,
  DEFAULT_OFFLINE_MAX_MS,
  LifeEngine,
  settleOffline,
  type LifeNeeds,
  type LifeSnapshot,
  type LifeStepInput,
} from '../../../electron/main/services/life/life-engine.js'
import { createRng } from '../../../electron/main/services/life/rng.js'
import { DEFAULT_CORE_STATE } from '../../../electron/main/state/state-manager.js'

// ---------------------------------------------------------------- 夹具

const NEED_KEYS = ['energy', 'curiosity', 'boredom', 'socialNeed'] as const

const START_NEEDS: LifeNeeds = { energy: 80, curiosity: 60, boredom: 20, socialNeed: 40 }

const MS_PER_HOUR = 3_600_000

type StepOverrides = Partial<Omit<LifeStepInput, 'needs'>> & { needs?: Partial<LifeNeeds> }

function makeInput(overrides: StepOverrides = {}): LifeStepInput {
  return {
    needs: { ...START_NEEDS, ...overrides.needs },
    behavior: overrides.behavior ?? 'idle',
    simTimeMs: overrides.simTimeMs ?? 0,
    deltaMs: overrides.deltaMs ?? 1000,
    hourOfDay: overrides.hourOfDay ?? 12,
  }
}

type SeriesOptions = Readonly<{
  steps: number
  start: LifeNeeds
  behavior: BehaviorState
  hourOfDay: number
  deltaMs?: number
}>

/** 连续步进并把每步输出反馈回去（模拟 Main 的真实循环：读需求 → 结算 → 整体写回）。 */
function runSeries(
  engine: LifeEngine,
  options: SeriesOptions,
): { snapshots: LifeSnapshot[]; last: LifeSnapshot } {
  const deltaMs = options.deltaMs ?? 1000
  let needs: LifeNeeds = options.start
  let simTimeMs = 0
  let last: LifeSnapshot | null = null
  const snapshots: LifeSnapshot[] = []
  for (let index = 0; index < options.steps; index += 1) {
    simTimeMs += deltaMs
    const snapshot = engine.step({
      needs,
      behavior: options.behavior,
      simTimeMs,
      deltaMs,
      hourOfDay: options.hourOfDay,
    })
    needs = snapshot.needs
    last = snapshot
    snapshots.push(snapshot)
  }
  if (last === null) throw new Error('runSeries 至少需要 1 步')
  return { snapshots, last }
}

function closeTo(actual: number, expected: number, tolerance = 1e-6): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `期望 ${expected}±${tolerance}，实际 ${actual}`,
  )
}

/** 边界/有限性断言失败时给出具体第几步、哪一项，便于定位。 */
function assertNeedsSane(needs: LifeNeeds, label: string): void {
  for (const key of NEED_KEYS) {
    const value = needs[key]
    if (!Number.isFinite(value)) assert.fail(`${label}：${key} 不是有限数（${String(value)}）`)
    if (value < 0 || value > 100) assert.fail(`${label}：${key}=${value} 越界`)
  }
}

function flattenNeeds(snapshots: readonly LifeSnapshot[]): number[] {
  const values: number[] = []
  for (const snapshot of snapshots) {
    values.push(
      snapshot.needs.energy,
      snapshot.needs.curiosity,
      snapshot.needs.boredom,
      snapshot.needs.socialNeed,
    )
  }
  return values
}

// ---------------------------------------------------------------- 默认配置

describe('LifeEngine 默认配置', () => {
  it('关键数值符合设计（速率 / 睡眠速率 / 单步上限 / 边界 / 阈值）', () => {
    assert.deepEqual(DEFAULT_LIFE_CONFIG.rates, { energy: -4, curiosity: 4, boredom: 3, socialNeed: 2.5 })
    assert.deepEqual(DEFAULT_LIFE_CONFIG.sleepRates, {
      energy: 20,
      curiosity: 0.8,
      boredom: 0.4,
      socialNeed: 0.5,
    })
    assert.equal(DEFAULT_LIFE_CONFIG.maxStepDelta, 1.5)
    assert.deepEqual(DEFAULT_LIFE_CONFIG.bounds, { min: 0, max: 100 })
    assert.equal(DEFAULT_LIFE_CONFIG.sleepEnergyThreshold, 15)
    assert.equal(DEFAULT_OFFLINE_MAX_MS, 2 * MS_PER_HOUR)
  })

  it('节律表 24 项且全部为正；深睡段（02–06）倍率低于白天任意小时', () => {
    assert.equal(DEFAULT_LIFE_CONFIG.circadian.length, 24)
    assert.equal(DEFAULT_CIRCADIAN.length, 24)
    assert.deepEqual(DEFAULT_LIFE_CONFIG.circadian, DEFAULT_CIRCADIAN)
    for (const factor of DEFAULT_CIRCADIAN) {
      assert.ok(Number.isFinite(factor) && factor > 0, `倍率必须是正有限数：${String(factor)}`)
    }
    const nightHours = [2, 3, 4, 5]
    const dayHours = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]
    for (const nightHour of nightHours) {
      for (const dayHour of dayHours) {
        assert.ok(
          DEFAULT_CIRCADIAN[nightHour] < DEFAULT_CIRCADIAN[dayHour],
          `${nightHour} 点倍率 ${DEFAULT_CIRCADIAN[nightHour]} 不低于 ${dayHour} 点 ${DEFAULT_CIRCADIAN[dayHour]}`,
        )
      }
    }
  })

  it('默认配置被深冻结，外部无法就地篡改', () => {
    assert.equal(Object.isFrozen(DEFAULT_LIFE_CONFIG), true)
    assert.equal(Object.isFrozen(DEFAULT_LIFE_CONFIG.rates), true)
    assert.equal(Object.isFrozen(DEFAULT_LIFE_CONFIG.sleepRates), true)
    assert.equal(Object.isFrozen(DEFAULT_LIFE_CONFIG.circadian), true)
    assert.equal(Object.isFrozen(DEFAULT_LIFE_CONFIG.bounds), true)
  })

  it('部分配置只覆盖传入的字段，其余保持默认', () => {
    const engine = new LifeEngine({ maxStepDelta: 0.25 })
    assert.equal(engine.config.maxStepDelta, 0.25)
    assert.deepEqual(engine.config.rates, DEFAULT_LIFE_CONFIG.rates)
    assert.deepEqual(engine.config.bounds, DEFAULT_LIFE_CONFIG.bounds)
    assert.equal(engine.config.sleepEnergyThreshold, DEFAULT_LIFE_CONFIG.sleepEnergyThreshold)
  })

  it('非法配置在构造期抛 RangeError（不静默退回默认值）', () => {
    assert.throws(() => new LifeEngine({ maxStepDelta: 0 }), RangeError)
    assert.throws(() => new LifeEngine({ maxStepDelta: -1 }), RangeError)
    assert.throws(() => new LifeEngine({ maxStepDelta: Number.NaN }), RangeError)
    assert.throws(() => new LifeEngine({ bounds: { min: 100, max: 0 } }), RangeError)
    assert.throws(() => new LifeEngine({ bounds: { min: 0, max: Number.POSITIVE_INFINITY } }), RangeError)
    assert.throws(() => new LifeEngine({ circadian: [1, 1, 1] }), RangeError)
    assert.throws(
      () => new LifeEngine({ circadian: DEFAULT_CIRCADIAN.map((factor, hour) => (hour === 3 ? 0 : factor)) }),
      RangeError,
    )
    assert.throws(
      () => new LifeEngine({ rates: { energy: Number.NaN, curiosity: 1, boredom: 1, socialNeed: 1 } }),
      RangeError,
    )
    assert.throws(
      () => new LifeEngine({ sleepEnergyThreshold: Number.POSITIVE_INFINITY }),
      RangeError,
    )
  })
})

// ---------------------------------------------------------------- 清醒

describe('LifeEngine 清醒时的需求变化', () => {
  it('清醒 1 小时（10:00，1000ms 步长 × 3600 步）：精力下降、其余三项上升', () => {
    const engine = new LifeEngine()
    const { last } = runSeries(engine, {
      steps: 3600,
      start: START_NEEDS,
      behavior: 'idle',
      hourOfDay: 10,
    })
    assert.equal(last.resting, false)
    assert.equal(last.circadianFactor, DEFAULT_CIRCADIAN[10])
    // 方向
    assert.ok(last.needs.energy < START_NEEDS.energy, '清醒 1 小时精力必须下降')
    assert.ok(last.needs.curiosity > START_NEEDS.curiosity, '清醒 1 小时好奇心必须上升')
    assert.ok(last.needs.boredom > START_NEEDS.boredom, '清醒 1 小时无聊度必须上升')
    assert.ok(last.needs.socialNeed > START_NEEDS.socialNeed, '清醒 1 小时社交需求必须上升')
    // 大致幅度：速率 × 1 小时 × 10:00 的节律倍率（1.2）
    closeTo(last.needs.energy, 80 - 4 * 1.2, 1e-4)
    closeTo(last.needs.curiosity, 60 + 4 * 1.2, 1e-4)
    closeTo(last.needs.boredom, 20 + 3 * 1.2, 1e-4)
    closeTo(last.needs.socialNeed, 40 + 2.5 * 1.2, 1e-4)
  })

  it('单步公式：1000ms 一步的变化 = 速率 × (1000/3600000) × 节律倍率', () => {
    const snapshot = new LifeEngine().step(makeInput({ hourOfDay: 10 }))
    closeTo(snapshot.needs.energy, 80 - 4 * (1000 / MS_PER_HOUR) * 1.2, 1e-12)
    closeTo(snapshot.needs.curiosity, 60 + 4 * (1000 / MS_PER_HOUR) * 1.2, 1e-12)
    closeTo(snapshot.needs.boredom, 20 + 3 * (1000 / MS_PER_HOUR) * 1.2, 1e-12)
    closeTo(snapshot.needs.socialNeed, 40 + 2.5 * (1000 / MS_PER_HOUR) * 1.2, 1e-12)
  })
})

// ---------------------------------------------------------------- 睡眠

describe('LifeEngine 睡眠时的需求变化', () => {
  it('睡眠 1 小时（03:00）：精力回升，好奇心上升显著慢于清醒', () => {
    const start: LifeNeeds = { energy: 40, curiosity: 60, boredom: 20, socialNeed: 40 }
    const sleeping = runSeries(new LifeEngine(), {
      steps: 3600,
      start,
      behavior: 'sleep',
      hourOfDay: 3,
    })
    const awake = runSeries(new LifeEngine(), {
      steps: 3600,
      start,
      behavior: 'idle',
      hourOfDay: 3,
    })
    assert.equal(sleeping.last.resting, true)
    assert.equal(awake.last.resting, false)

    // 精力：睡眠回升、清醒下降
    closeTo(sleeping.last.needs.energy, 40 + 20 * 0.35, 1e-4)
    assert.ok(sleeping.last.needs.energy > start.energy, '睡眠必须回升精力')
    assert.ok(awake.last.needs.energy < start.energy, '清醒必须消耗精力')

    // 其他项：睡眠速率慢 5–10 倍
    const sleepCuriosity = sleeping.last.needs.curiosity - start.curiosity
    const awakeCuriosity = awake.last.needs.curiosity - start.curiosity
    closeTo(sleepCuriosity, 0.8 * 0.35, 1e-6)
    closeTo(awakeCuriosity, 4 * 0.35, 1e-6)
    assert.ok(sleepCuriosity > 0, '睡眠期需求仍缓慢上升（不是冻结）')
    assert.ok(sleepCuriosity * 3 < awakeCuriosity, '睡眠期上升必须显著变慢')
  })

  it('rest 与 sleep 使用同一张睡眠速率表', () => {
    const start: LifeNeeds = { energy: 50, curiosity: 40, boredom: 30, socialNeed: 60 }
    const rest = new LifeEngine().step({
      needs: start,
      behavior: 'rest',
      simTimeMs: 60_000,
      deltaMs: 60_000,
      hourOfDay: 15,
    })
    const sleep = new LifeEngine().step({
      needs: start,
      behavior: 'sleep',
      simTimeMs: 60_000,
      deltaMs: 60_000,
      hourOfDay: 15,
    })
    assert.equal(rest.resting, true)
    assert.equal(sleep.resting, true)
    assert.deepEqual(rest.needs, sleep.needs)
    assert.ok(rest.needs.energy > start.energy)
  })

  it('精力低于阈值时 idle 也按休息结算，且快照不含任何行为状态字段', () => {
    const start: LifeNeeds = { energy: 10, curiosity: 40, boredom: 30, socialNeed: 60 }
    const snapshot = new LifeEngine().step({
      needs: start,
      behavior: 'idle',
      simTimeMs: 60_000,
      deltaMs: 60_000,
      hourOfDay: 15,
    })
    assert.equal(snapshot.resting, true, '精力 10 低于阈值 15，应按休息结算')
    assert.ok(snapshot.needs.energy > start.energy)
    // 行为状态由 BehaviorEngine 独占：LifeEngine 的输出里根本没有 behavior 字段。
    assert.deepEqual(Object.keys(snapshot).sort(), [
      'circadianFactor',
      'cumulativeAwakeMs',
      'cumulativeSleepMs',
      'needs',
      'resting',
      'simTimeMs',
    ])
  })

  it('精力高于阈值且为 idle 时不会误判为休息', () => {
    const snapshot = new LifeEngine().step(
      makeInput({ needs: { energy: 40 }, behavior: 'idle', deltaMs: 60_000, hourOfDay: 15 }),
    )
    assert.equal(snapshot.resting, false)
    assert.ok(snapshot.needs.energy < 40)
  })
})

// ---------------------------------------------------------------- 昼夜节律

describe('LifeEngine 昼夜节律', () => {
  it('03:00 与 15:00 的 energy 步变化不同，且夜间下降更少', () => {
    const night = new LifeEngine().step(makeInput({ hourOfDay: 3, deltaMs: 600_000 }))
    const day = new LifeEngine().step(makeInput({ hourOfDay: 15, deltaMs: 600_000 }))
    const nightDelta = night.needs.energy - START_NEEDS.energy
    const dayDelta = day.needs.energy - START_NEEDS.energy
    assert.notEqual(nightDelta, dayDelta)
    assert.ok(nightDelta < 0 && dayDelta < 0, '清醒时精力都应在下降')
    assert.ok(nightDelta > dayDelta, `夜间下降 ${nightDelta} 应少于白天 ${dayDelta}`)
    assert.ok(night.circadianFactor < day.circadianFactor)
  })

  it('相邻小时的倍率不同，产生的步变化也不同（08:00 vs 09:00）', () => {
    const eight = new LifeEngine().step(makeInput({ hourOfDay: 8, deltaMs: 600_000 }))
    const nine = new LifeEngine().step(makeInput({ hourOfDay: 9, deltaMs: 600_000 }))
    assert.notEqual(eight.circadianFactor, nine.circadianFactor)
    assert.notEqual(eight.needs.curiosity, nine.needs.curiosity)
  })

  it('circadianFactor 等于节律表对应项，小数小时取整到所在小时', () => {
    const engine = new LifeEngine()
    const early = engine.step(makeInput({ hourOfDay: 3.9 }))
    assert.equal(early.circadianFactor, DEFAULT_CIRCADIAN[3])
    const late = engine.step(makeInput({ hourOfDay: 23.5 }))
    assert.equal(late.circadianFactor, DEFAULT_CIRCADIAN[23])
    const noon = engine.step(makeInput({ hourOfDay: 12 }))
    assert.equal(noon.circadianFactor, DEFAULT_CIRCADIAN[12])
  })
})

// ---------------------------------------------------------------- 单步上限

describe('LifeEngine 单步上限', () => {
  it('deltaMs = 1 小时时单步变化被 maxStepDelta 截断', () => {
    const snapshot = new LifeEngine().step(
      makeInput({ deltaMs: MS_PER_HOUR, hourOfDay: 15 }),
    )
    for (const key of NEED_KEYS) {
      const delta = snapshot.needs[key] - START_NEEDS[key]
      assert.ok(
        Math.abs(delta) <= DEFAULT_LIFE_CONFIG.maxStepDelta,
        `${key} 单步变化 ${delta} 超过上限 ${DEFAULT_LIFE_CONFIG.maxStepDelta}`,
      )
    }
    // 15:00 的原始速率（energy -4.8 / curiosity +4.8）都远超上限，应恰好被截到 ±1.5。
    closeTo(snapshot.needs.energy, 80 - DEFAULT_LIFE_CONFIG.maxStepDelta)
    closeTo(snapshot.needs.curiosity, 60 + DEFAULT_LIFE_CONFIG.maxStepDelta)
  })

  it('deltaMs = 24 小时同样被截断，不会一步跳满', () => {
    const snapshot = new LifeEngine().step(
      makeInput({ deltaMs: 24 * MS_PER_HOUR, hourOfDay: 15, behavior: 'sleep' }),
    )
    for (const key of NEED_KEYS) {
      const delta = snapshot.needs[key] - START_NEEDS[key]
      assert.ok(Math.abs(delta) <= DEFAULT_LIFE_CONFIG.maxStepDelta + 1e-12, `${key} 单步变化 ${delta}`)
    }
    assertNeedsSane(snapshot.needs, '超大 deltaMs')
  })

  it('自定义 maxStepDelta 生效', () => {
    const engine = new LifeEngine({ maxStepDelta: 0.01 })
    const snapshot = engine.step(makeInput({ deltaMs: MS_PER_HOUR, hourOfDay: 15 }))
    closeTo(snapshot.needs.energy, 80 - 0.01)
    closeTo(snapshot.needs.curiosity, 60 + 0.01)
  })
})

// ---------------------------------------------------------------- 边界与有界性

describe('LifeEngine 需求边界', () => {
  it('24 虚拟小时（86400 步，1000ms 步长）全程在 [0,100] 内且无 NaN', () => {
    const engine = new LifeEngine()
    let needs: LifeNeeds = START_NEEDS
    for (let step = 1; step <= 86_400; step += 1) {
      const simTimeMs = step * 1000
      const hourOfDay = Math.floor(simTimeMs / MS_PER_HOUR) % 24
      const behavior: BehaviorState = hourOfDay >= 23 || hourOfDay < 7 ? 'sleep' : 'idle'
      needs = engine.step({ needs, behavior, simTimeMs, deltaMs: 1000, hourOfDay }).needs
      if (step % 3600 === 0 || step === 1) {
        assertNeedsSane(needs, `第 ${step} 步（${hourOfDay} 点，${behavior}）`)
      }
    }
    // 白天消耗 + 夜间恢复确实发生过（不是全程贴着边界不动）。
    assert.ok(needs.energy < DEFAULT_LIFE_CONFIG.bounds.max)
  })

  it('已经贴着边界的需求不会被推出边界', () => {
    const snapshot = new LifeEngine().step({
      needs: { energy: 100, curiosity: 100, boredom: 0, socialNeed: 0 },
      behavior: 'sleep',
      simTimeMs: MS_PER_HOUR,
      deltaMs: MS_PER_HOUR,
      hourOfDay: 15,
    })
    assert.equal(snapshot.needs.energy, DEFAULT_LIFE_CONFIG.bounds.max)
    assert.equal(snapshot.needs.curiosity, DEFAULT_LIFE_CONFIG.bounds.max)
    assertNeedsSane(snapshot.needs, '贴合边界')

    // 清醒且精力充足（> 阈值）时，已经顶到上限的 boredom / socialNeed 不会再涨出去。
    const awake = new LifeEngine().step({
      needs: { energy: 40, curiosity: 0, boredom: 100, socialNeed: 100 },
      behavior: 'idle',
      simTimeMs: MS_PER_HOUR,
      deltaMs: MS_PER_HOUR,
      hourOfDay: 15,
    })
    assert.equal(awake.needs.boredom, DEFAULT_LIFE_CONFIG.bounds.max)
    assert.equal(awake.needs.socialNeed, DEFAULT_LIFE_CONFIG.bounds.max)
    assert.ok(awake.needs.energy < 40, '清醒时精力继续下降')
    assertNeedsSane(awake.needs, '贴上边界')

    // 精力为 0 时会被判为休息（低于 sleepEnergyThreshold），回升但依然被夹在边界内。
    const depleted = new LifeEngine().step({
      needs: { energy: 0, curiosity: 0, boredom: 100, socialNeed: 100 },
      behavior: 'idle',
      simTimeMs: MS_PER_HOUR,
      deltaMs: MS_PER_HOUR,
      hourOfDay: 15,
    })
    assert.equal(depleted.resting, true)
    assert.ok(depleted.needs.energy > 0 && depleted.needs.energy <= DEFAULT_LIFE_CONFIG.bounds.max)
    assertNeedsSane(depleted.needs, '贴下边界')
  })

  it('输入越界但有限时会先收敛回边界，而不是整步拒绝或越界输出', () => {
    const high = new LifeEngine().step(
      makeInput({ needs: { energy: 150, curiosity: 150, boredom: 150, socialNeed: 150 }, behavior: 'sleep' }),
    )
    for (const key of NEED_KEYS) {
      assert.ok(high.needs[key] <= DEFAULT_LIFE_CONFIG.bounds.max, `${key} 未被夹住`)
    }
    const low = new LifeEngine().step(
      makeInput({ needs: { energy: -50, curiosity: -50, boredom: -50, socialNeed: -50 }, behavior: 'idle' }),
    )
    for (const key of NEED_KEYS) {
      assert.ok(low.needs[key] >= DEFAULT_LIFE_CONFIG.bounds.min, `${key} 未被夹住`)
    }
  })

  it('极端 deltaMs（Number.MAX_VALUE）不产生 Infinity/NaN', () => {
    const snapshot = new LifeEngine().step(
      makeInput({ deltaMs: Number.MAX_VALUE, hourOfDay: 15 }),
    )
    assertNeedsSane(snapshot.needs, 'MAX_VALUE deltaMs')
  })
})

// ---------------------------------------------------------------- 60 倍速长跑回归

const ACCEL_STEPS = 21_600 // 60 倍速语义下 6 个模拟小时（1000ms 步长）

/** 6 个虚拟小时、每步 1 秒的清醒长跑；注入固定种子以同时验证 rng 路径的确定性。 */
function runAccelerated(seed: number): LifeSnapshot[] {
  const engine = new LifeEngine(undefined, createRng(seed))
  let needs: LifeNeeds = START_NEEDS
  const snapshots: LifeSnapshot[] = []
  for (let step = 1; step <= ACCEL_STEPS; step += 1) {
    const simTimeMs = step * 1000
    const hourOfDay = Math.floor(simTimeMs / MS_PER_HOUR) % 24
    const snapshot = engine.step({ needs, behavior: 'idle', simTimeMs, deltaMs: 1000, hourOfDay })
    needs = snapshot.needs
    snapshots.push(snapshot)
  }
  return snapshots
}

describe('LifeEngine 60 倍速长跑回归', () => {
  it('6 虚拟小时全程有界、无 NaN，同种子两次运行逐步相等', () => {
    const first = runAccelerated(86_400)
    const second = runAccelerated(86_400)
    assert.equal(first.length, ACCEL_STEPS)
    assert.deepEqual(flattenNeeds(second), flattenNeeds(first), '同种子两次运行必须逐步相等')

    for (let index = 0; index < first.length; index += 1) {
      const snapshot: LifeSnapshot | undefined = first[index]
      if (snapshot === undefined) assert.fail(`缺少第 ${index} 步结果`)
      assertNeedsSane(snapshot.needs, `第 ${index + 1} 步`)
    }
  })

  it('需求没有卡在边界不动：大部分步里有中间区间的需求在变化', () => {
    const snapshots = runAccelerated(86_400)
    let movingMidRange = 0
    for (let index = 1; index < snapshots.length; index += 1) {
      const current: LifeSnapshot | undefined = snapshots[index]
      const previous: LifeSnapshot | undefined = snapshots[index - 1]
      if (current === undefined || previous === undefined) continue
      const changing = NEED_KEYS.some((key) => {
        const value = current.needs[key]
        return value !== previous.needs[key] && value > 0 && value < 100
      })
      if (changing) movingMidRange += 1
    }
    assert.ok(
      movingMidRange > ACCEL_STEPS / 2,
      `只有 ${movingMidRange} 步存在中间区间的变化，需求疑似被钉在边界`,
    )
    // 6 小时后需求确实移动过（不是"算完没变"）。
    const firstSnapshot: LifeSnapshot | undefined = snapshots[0]
    const lastSnapshot: LifeSnapshot | undefined = snapshots[snapshots.length - 1]
    assert.ok(firstSnapshot !== undefined)
    assert.ok(lastSnapshot !== undefined)
    assert.notDeepEqual(lastSnapshot.needs, firstSnapshot.needs)
    assert.ok(lastSnapshot.needs.energy < START_NEEDS.energy)
  })
})

// ---------------------------------------------------------------- 非法输入

describe('LifeEngine 非法输入', () => {
  it('NaN / 负 delta / 越界小时 / 非法 simTimeMs 都原样返回上一次快照', () => {
    const engine = new LifeEngine()
    const valid = engine.step(makeInput({ simTimeMs: 1000, hourOfDay: 12, deltaMs: 1000 }))
    const invalidCases: ReadonlyArray<readonly [string, StepOverrides]> = [
      ['needs.energy = NaN', { needs: { energy: Number.NaN } }],
      ['needs.curiosity = NaN', { needs: { curiosity: Number.NaN } }],
      ['needs.boredom = NaN', { needs: { boredom: Number.NaN } }],
      ['needs.socialNeed = NaN', { needs: { socialNeed: Number.NaN } }],
      ['needs.energy = Infinity', { needs: { energy: Number.POSITIVE_INFINITY } }],
      ['deltaMs = 0', { deltaMs: 0 }],
      ['deltaMs = -1000', { deltaMs: -1000 }],
      ['deltaMs = NaN', { deltaMs: Number.NaN }],
      ['deltaMs = Infinity', { deltaMs: Number.POSITIVE_INFINITY }],
      ['hourOfDay = -1', { hourOfDay: -1 }],
      ['hourOfDay = 24', { hourOfDay: 24 }],
      ['hourOfDay = 25', { hourOfDay: 25 }],
      ['hourOfDay = NaN', { hourOfDay: Number.NaN }],
      ['simTimeMs = -1', { simTimeMs: -1 }],
      ['simTimeMs = NaN', { simTimeMs: Number.NaN }],
    ]
    for (const [label, overrides] of invalidCases) {
      const snapshot = engine.step(makeInput(overrides))
      assert.equal(snapshot, valid, `非法输入（${label}）必须原样返回上一次快照`)
      assertNeedsSane(snapshot.needs, label)
    }
  })

  it('非法输入之后仍能正常结算（坏输入不会污染后续状态）', () => {
    const engine = new LifeEngine()
    engine.step(makeInput({ needs: { energy: Number.NaN } }))
    engine.step(makeInput({ deltaMs: -1 }))
    const snapshot = engine.step(makeInput({ simTimeMs: 5000, hourOfDay: 10 }))
    assert.equal(snapshot.simTimeMs, 5000)
    assert.equal(snapshot.needs.energy, 80 - 4 * (1000 / MS_PER_HOUR) * 1.2)
    assertNeedsSane(snapshot.needs, '恢复后')
  })

  it('从未收到有效输入时返回的兜底需求与 DEFAULT_CORE_STATE 一致', () => {
    const engine = new LifeEngine()
    const snapshot = engine.step(makeInput({ needs: { energy: Number.NaN } }))
    assert.deepEqual(snapshot.needs, DEFAULT_CORE_STATE.needs)
    assert.equal(snapshot.simTimeMs, 0)
    assert.equal(snapshot.resting, false)
  })
})

// ---------------------------------------------------------------- 确定性

describe('LifeEngine 确定性', () => {
  it('未注入 rng 时两次运行完全一致（默认配置没有隐藏随机）', () => {
    const run = (): number[] => {
      const { snapshots } = runSeries(new LifeEngine(), {
        steps: 600,
        start: START_NEEDS,
        behavior: 'idle',
        hourOfDay: 20,
      })
      return flattenNeeds(snapshots)
    }
    assert.deepEqual(run(), run())
  })

  it('同种子同输入完全一致；不同种子有个体差异且不超过 ±5%', () => {
    const run = (seed: number): LifeSnapshot => {
      const engine = new LifeEngine(undefined, createRng(seed))
      const { last } = runSeries(engine, {
        steps: 3600,
        start: START_NEEDS,
        behavior: 'idle',
        hourOfDay: 10,
      })
      return last
    }
    const first = run(1)
    const second = run(2)
    const replay = run(1)
    assert.deepEqual(replay.needs, first.needs, '同种子必须可复现')
    assert.notDeepEqual(second.needs, first.needs, '不同种子应有个体差异')
    // 个体差异倍率 ∈ [0.95,1.05]，所以 1 小时的精力降幅只在 [4.56, 5.04] 内。
    for (const snapshot of [first, second]) {
      const drop = 80 - snapshot.needs.energy
      assert.ok(drop > 4.56 - 1e-6 && drop < 5.04 + 1e-6, `精力降幅 ${drop} 超出个体差异范围`)
    }
  })

  it('rng 返回坏值也不会把 NaN 带进需求', () => {
    const engine = new LifeEngine(undefined, () => Number.NaN)
    const snapshot = engine.step(makeInput({ hourOfDay: 10 }))
    assertNeedsSane(snapshot.needs, '坏 rng')
  })

  it('step 不修改入参（纯函数式）', () => {
    const input = makeInput({ hourOfDay: 10 })
    const before: LifeStepInput = { ...input, needs: { ...input.needs } }
    new LifeEngine().step(input)
    assert.deepEqual(input, before)
  })
})

// ---------------------------------------------------------------- pressure

describe('LifeEngine pressure 摘要', () => {
  it('把需求归一化成 0–1，且不修改快照', () => {
    const engine = new LifeEngine()
    const snapshot = engine.step(
      makeInput({
        needs: { energy: 90, curiosity: 80, boredom: 60, socialNeed: 100 },
        deltaMs: 1,
        hourOfDay: 12,
      }),
    )
    const before = snapshot.needs
    const pressure = engine.pressure(snapshot)
    closeTo(pressure.exhaustion, 0.1, 1e-4)
    closeTo(pressure.curiosity, 0.8, 1e-4)
    closeTo(pressure.boredom, 0.6, 1e-4)
    assert.equal(pressure.loneliness, 1)
    assert.deepEqual(snapshot.needs, before, 'pressure 不得修改快照')
    for (const value of Object.values(pressure)) {
      assert.ok(value >= 0 && value <= 1, `压力值必须在 0–1：${String(value)}`)
    }
  })

  it('精力为 0 时 exhaustion 为 1，越高越小', () => {
    const engine = new LifeEngine()
    const empty = engine.step(makeInput({ needs: { energy: 0 }, behavior: 'idle', deltaMs: 1 }))
    const full = engine.step(makeInput({ needs: { energy: 100 }, behavior: 'sleep', deltaMs: 1 }))
    closeTo(engine.pressure(empty).exhaustion, 1, 1e-6)
    assert.equal(engine.pressure(full).exhaustion, 0)
  })

  it('坏数据按"无压力"处理，不放大成极端值', () => {
    const engine = new LifeEngine()
    const broken: LifeSnapshot = Object.freeze({
      needs: Object.freeze({
        energy: Number.NaN,
        curiosity: Number.NaN,
        boredom: Number.NaN,
        socialNeed: Number.NaN,
      }),
      resting: false,
      circadianFactor: 1,
      simTimeMs: 0,
      cumulativeSleepMs: 0,
      cumulativeAwakeMs: 0,
    })
    const pressure = engine.pressure(broken)
    assert.deepEqual(pressure, { exhaustion: 0, curiosity: 0, boredom: 0, loneliness: 0 })
  })
})

// ---------------------------------------------------------------- 离线有界恢复

describe('settleOffline 离线有界恢复', () => {
  const baseNeeds: LifeNeeds = { energy: 20, curiosity: 50, boredom: 30, socialNeed: 40 }
  const NOW = 10_000_000

  it('离线 30 分钟只回一点精力，5 小时按 2 小时上限结算，两者不同', () => {
    const short = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - 30 * 60_000,
      now: NOW,
    })
    const long = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - 5 * MS_PER_HOUR,
      now: NOW,
    })
    assert.equal(short.resting, true)
    closeTo(short.needs.energy, 20 + 20 * 0.5)
    closeTo(long.needs.energy, 20 + 20 * 2)
    assert.notDeepEqual(short.needs, long.needs)
    assert.ok(long.needs.energy > short.needs.energy)
  })

  it('超过 maxOfflineMs 的离线与恰好 maxOfflineMs 的结算结果完全一致', () => {
    const capped = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - 2 * MS_PER_HOUR,
      now: NOW,
    })
    const beyond = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - 72 * MS_PER_HOUR,
      now: NOW,
    })
    assert.deepEqual(beyond.needs, capped.needs)
    assert.equal(DEFAULT_OFFLINE_MAX_MS, 2 * MS_PER_HOUR)
  })

  it('不累积 boredom / socialNeed（关机不该被惩罚）', () => {
    const snapshot = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - 5 * MS_PER_HOUR,
      now: NOW,
    })
    assert.equal(snapshot.needs.boredom, baseNeeds.boredom)
    assert.equal(snapshot.needs.socialNeed, baseNeeds.socialNeed)
    assert.equal(snapshot.needs.curiosity, baseNeeds.curiosity)
  })

  it('精力回升不超过 bounds 上限', () => {
    const snapshot = settleOffline({
      needs: { energy: 95, curiosity: 50, boredom: 30, socialNeed: 40 },
      lastShutdownAt: NOW - 10 * MS_PER_HOUR,
      now: NOW,
    })
    assert.equal(snapshot.needs.energy, DEFAULT_LIFE_CONFIG.bounds.max)
    assertNeedsSane(snapshot.needs, '离线回满')
  })

  it('时钟回拨（lastShutdownAt > now）安全：不结算、不产出 NaN', () => {
    const snapshot = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW + 60_000,
      now: NOW,
    })
    assert.deepEqual(snapshot.needs, baseNeeds)
    assert.equal(snapshot.resting, true)
    assertNeedsSane(snapshot.needs, '时钟回拨')
  })

  it('非法时间戳 / 损坏需求不会产出 NaN', () => {
    const broken = settleOffline({
      needs: { energy: Number.NaN, curiosity: Number.NaN, boredom: Number.NaN, socialNeed: Number.NaN },
      lastShutdownAt: Number.NaN,
      now: Number.NaN,
    })
    assertNeedsSane(broken.needs, '损坏快照')
    // 非有限需求回退到区间中点，再叠加 0 时长恢复。
    assert.equal(broken.needs.energy, 50)
    assert.equal(broken.needs.socialNeed, 50)
  })

  it('可配置 maxOfflineMs，非法上限退回默认 2 小时', () => {
    const oneHour = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - 10 * MS_PER_HOUR,
      now: NOW,
      maxOfflineMs: MS_PER_HOUR,
    })
    closeTo(oneHour.needs.energy, 20 + 20)

    const fallback = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - 10 * MS_PER_HOUR,
      now: NOW,
      maxOfflineMs: 0,
    })
    closeTo(fallback.needs.energy, 20 + 20 * 2)
  })

  it('快照字段符合约定：resting = true、circadianFactor = 1、不推进模拟时钟', () => {
    const snapshot = settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - MS_PER_HOUR,
      now: NOW,
    })
    assert.equal(snapshot.resting, true)
    assert.equal(snapshot.circadianFactor, 1)
    assert.equal(snapshot.simTimeMs, 0)
    assert.equal(Object.isFrozen(snapshot), true)
    assert.equal(Object.isFrozen(snapshot.needs), true)
  })

  it('即使 sleepRates.energy 被配成负数，离线休息也不会倒扣精力', () => {
    const engine = new LifeEngine({
      sleepRates: { energy: -10, curiosity: 1, boredom: 0.5, socialNeed: 0.5 },
    })
    const snapshot = engine.settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - MS_PER_HOUR,
      now: NOW,
    })
    assert.equal(snapshot.needs.energy, baseNeeds.energy)
  })

  it('LifeEngine#settleOffline 使用实例配置（自定义睡眠速率与边界）', () => {
    const engine = new LifeEngine({
      sleepRates: { energy: 10, curiosity: 1, boredom: 0.5, socialNeed: 0.5 },
    })
    const snapshot = engine.settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - MS_PER_HOUR,
      now: NOW,
    })
    closeTo(snapshot.needs.energy, 20 + 10)

    const narrow = new LifeEngine({ bounds: { min: 0, max: 50 } })
    const clamped = narrow.settleOffline({
      needs: baseNeeds,
      lastShutdownAt: NOW - 2 * MS_PER_HOUR,
      now: NOW,
    })
    assert.equal(clamped.needs.energy, 50)
  })

  it('离线结算不修改实例的"上一次快照"（纯函数）', () => {
    const engine = new LifeEngine()
    const before = engine.step(makeInput({ hourOfDay: 10 }))
    engine.settleOffline({ needs: baseNeeds, lastShutdownAt: NOW - MS_PER_HOUR, now: NOW })
    const after = engine.step(makeInput({ needs: { energy: Number.NaN } }))
    assert.equal(after, before, 'settleOffline 不应改写 step 的兜底快照')
  })
})
