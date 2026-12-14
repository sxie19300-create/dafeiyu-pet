// Phase 3 加速虚拟时间长时回归：把「需求 → 行为 → 权威状态」三段按 60 倍速跑 6 个虚拟小时，
// 断言不会出现死锁、抖动、越界或不可复现。
//
// 为什么要在单元测试里做长时回归：真机跑 6 小时不现实，而这三段都是纯函数/注入式，
// 加速虚拟时间可以覆盖"真实时间尺度上才会暴露"的问题（边界收敛、节流窗口、漂移）。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BehaviorEngine } from '../../../electron/main/services/behavior/behavior-engine.js'
import type { BehaviorInputs } from '../../../electron/main/services/behavior/behavior-engine.js'
import { LifeEngine } from '../../../electron/main/services/life/life-engine.js'
import { createRng } from '../../../electron/main/services/life/rng.js'
import { DEFAULT_CORE_STATE, StateManager } from '../../../electron/main/state/state-manager.js'

const TICK_MS = 1000
const VIRTUAL_HOURS = 6
const TIME_SCALE = 60
const STEPS = Math.round((VIRTUAL_HOURS * 3_600_000) / TICK_MS)

type ReplayReport = Readonly<{
  steps: number
  switches: number
  maxSwitchesPerHour: number
  stateDurations: Readonly<Record<string, number>>
  finalNeeds: Readonly<Record<string, number>>
  minNeeds: Readonly<Record<string, number>>
  maxNeeds: Readonly<Record<string, number>>
  behaviorSequence: readonly string[]
  version: number
}>

/** 用固定种子跑一段加速虚拟时间，返回可核验的回放报告。 */
function replay(seed: number): ReplayReport {
  const life = new LifeEngine(undefined, createRng(seed))
  const behavior = new BehaviorEngine(undefined, createRng(seed + 1))
  const stateManager = new StateManager(DEFAULT_CORE_STATE)

  let simTimeMs = 0
  let switches = 0
  let switchesThisHour = 0
  let maxSwitchesPerHour = 0
  const stateDurations: Record<string, number> = {}
  const behaviorSequence: string[] = []
  const minNeeds = { energy: Infinity, curiosity: Infinity, boredom: Infinity, socialNeed: Infinity }
  const maxNeeds = { energy: -Infinity, curiosity: -Infinity, boredom: -Infinity, socialNeed: -Infinity }

  for (let step = 0; step < STEPS; step += 1) {
    simTimeMs += TICK_MS
    const hourOfDay = Math.floor((simTimeMs / 3_600_000) % 24)
    const core = stateManager.state
    const lifeSnapshot = life.step({
      needs: core.needs,
      behavior: core.behavior,
      simTimeMs,
      deltaMs: TICK_MS,
      hourOfDay,
    })
    const inputs: BehaviorInputs = {
      simTimeMs,
      needs: lifeSnapshot.needs,
      emotion: core.emotion,
      emotionIntensity: 0.5,
      interactionMode: 'none',
      hourOfDay,
      userReturned: false,
      personality: {
        playfulness: core.personality.traits.playfulness,
        affection: core.personality.traits.affection,
        independence: core.personality.traits.independence,
        nightOwl: core.personality.traits.nightOwl,
      },
    }
    const decision = behavior.update(inputs)
    const patch: { needs: typeof lifeSnapshot.needs; simulationTimeMs: number; behavior?: string } = {
      needs: lifeSnapshot.needs,
      simulationTimeMs: simTimeMs,
    }
    if (decision.changed) patch.behavior = decision.state
    stateManager.apply(patch as never, decision.changed ? 'switch' : 'life-tick')
    if (decision.changed) {
      switches += 1
      switchesThisHour += 1
      behaviorSequence.push(decision.state)
    }
    stateDurations[stateManager.state.behavior] = (stateDurations[stateManager.state.behavior] ?? 0) + TICK_MS
    for (const key of ['energy', 'curiosity', 'boredom', 'socialNeed'] as const) {
      const value = stateManager.state.needs[key]
      assert.ok(Number.isFinite(value), `needs.${key} 出现非有限值（step=${step}）`)
      assert.ok(value >= 0 && value <= 100, `needs.${key}=${value} 越界（step=${step}）`)
      minNeeds[key] = Math.min(minNeeds[key], value)
      maxNeeds[key] = Math.max(maxNeeds[key], value)
    }
    if ((step + 1) % 3600 === 0) {
      maxSwitchesPerHour = Math.max(maxSwitchesPerHour, switchesThisHour)
      switchesThisHour = 0
    }
  }

  return {
    steps: STEPS,
    switches,
    maxSwitchesPerHour,
    stateDurations,
    finalNeeds: { ...stateManager.state.needs },
    minNeeds,
    maxNeeds,
    behaviorSequence,
    version: stateManager.version,
  }
}

describe(`加速虚拟时间回放：${VIRTUAL_HOURS} 虚拟小时 @ ${TIME_SCALE}×`, () => {
  it('全程需求有界、无死状态、切换频率合理', () => {
    const report = replay(20261213)
    // 需求确实在演进（不是常量），但始终在边界内。
    const moved = (['energy', 'curiosity', 'boredom', 'socialNeed'] as const)
      .filter(key => report.maxNeeds[key] - report.minNeeds[key] >= 1)
    assert.ok(moved.length >= 3, `只有 ${moved.join('/')} 在变化，需求演进不足`)
    // 自主生活：6 小时内必须有切换，但绝不能高频抖动（每分钟上限 6 → 每小时上限 360）。
    assert.ok(report.switches >= 3, `6 小时内只切换了 ${report.switches} 次，可能是死状态`)
    assert.ok(report.maxSwitchesPerHour <= 360, `单小时切换 ${report.maxSwitchesPerHour} 次，存在抖动`)
    // 至少经历过两种状态（不是永远 idle）。
    const distinct = new Set(report.behaviorSequence)
    assert.ok(distinct.size >= 2, `行为状态只有 ${[...distinct].join('/')}，自主生活不成立`)
    // 权威状态版本单调增长（每一步都写过）。
    assert.equal(report.version, STEPS + 1)
  })

  it('同种子可复现：两次回放的报告逐字段相等', () => {
    const first = replay(777)
    const second = replay(777)
    assert.deepEqual(first, second)
  })

  it('不同种子产生不同的生活轨迹（但都合法）', () => {
    const a = replay(1)
    const b = replay(2)
    assert.notDeepEqual(a.behaviorSequence, b.behaviorSequence)
    for (const report of [a, b]) {
      assert.ok(report.switches >= 3)
      assert.ok(report.maxSwitchesPerHour <= 360)
    }
  })

  it('回放报告可作为阶段证据打印（便于交接包粘贴）', () => {
    const report = replay(20261213)
    const summary = {
      steps: report.steps,
      switches: report.switches,
      maxSwitchesPerHour: report.maxSwitchesPerHour,
      distinctStates: [...new Set(report.behaviorSequence)].sort(),
      durationsMinutes: Object.fromEntries(
        Object.entries(report.stateDurations).map(([state, ms]) => [state, Math.round((ms / 60_000) * 10) / 10]),
      ),
      finalNeeds: Object.fromEntries(
        Object.entries(report.finalNeeds).map(([key, value]) => [key, Math.round(value * 10) / 10]),
      ),
    }
    process.stdout.write(`REPLAY ${JSON.stringify(summary)}\n`)
    assert.ok(summary.steps > 0)
  })
})
