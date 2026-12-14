// 权威生命状态容器（StateManager）的确定性测试。
//
// 这里钉住的是"权威状态只走一条路"：
//   - 任何越界写入都抛错且不产生任何状态变化（原子），不做静默 clamp；
//   - 版本号只增不减，代次与版本号分离；
//   - 订阅只在 apply 后同步触发一次，取消后不再触发；
//   - 外部拿到的 state 无法被篡改，旧引用在写入后仍是原值。
// 时间全部由注入的 now() 决定，因此 updatedAt 可精确断言。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { EmotionType, PersonalityProfile } from '../../../src/shared/contracts.js'
import type { CoreState } from '../../../electron/main/state/state-manager.js'
import {
  DEFAULT_CORE_STATE,
  DEFAULT_PERSONALITY,
  StateManager,
  StateValidationError,
} from '../../../electron/main/state/state-manager.js'

/** 可控墙钟：测试里显式设定"现在是几点"，避免依赖真实时间。 */
function controllableClock(start: number): { now: () => number; set: (next: number) => void } {
  const holder = { value: start }
  return {
    now: () => holder.value,
    set: (next: number) => { holder.value = next },
  }
}

describe('StateManager 初始状态', () => {
  it('构造后即满足全部不变量，updatedAt 取自注入时钟', () => {
    const clock = controllableClock(5_000)
    const manager = new StateManager({}, { now: clock.now })
    const state = manager.state
    assert.equal(state.behavior, 'idle')
    assert.equal(state.emotion, 'neutral')
    assert.deepEqual(state.needs, DEFAULT_CORE_STATE.needs)
    assert.equal(state.bond, 50)
    assert.equal(state.simulationTimeMs, 0)
    assert.equal(state.updatedAt, 5_000)
    assert.equal(manager.version, 1)
    assert.equal(manager.generation, 1)
  })

  it('初始状态可覆盖，且顶层与已知嵌套对象全部冻结', () => {
    const manager = new StateManager({
      bond: 12,
      emotion: 'happy',
      needs: { energy: 1, curiosity: 2, boredom: 3, socialNeed: 4 },
    }, { now: () => 0 })
    assert.equal(manager.state.bond, 12)
    assert.equal(manager.state.emotion, 'happy')
    assert.deepEqual(manager.state.needs, { energy: 1, curiosity: 2, boredom: 3, socialNeed: 4 })

    const frozenCandidates: readonly object[] = [
      manager.state,
      manager.state.needs,
      manager.state.personality,
      manager.state.personality.coreIdentity,
      manager.state.personality.traits,
      DEFAULT_CORE_STATE,
      DEFAULT_CORE_STATE.needs,
      DEFAULT_PERSONALITY,
      DEFAULT_PERSONALITY.traits,
    ]
    for (const candidate of frozenCandidates) {
      assert.equal(Object.isFrozen(candidate), true)
    }
  })

  it('非法初始状态在构造时抛错，错误信息带 reason=constructor', () => {
    assert.throws(() => new StateManager({ bond: 101 }), StateValidationError)
    assert.throws(() => new StateManager({ bond: Number.NaN }), /reason=constructor/)
    assert.throws(
      () => new StateManager({ needs: { energy: Number.NaN, curiosity: 0, boredom: 0, socialNeed: 0 } }),
      /needs\.energy/,
    )
    assert.throws(
      () => new StateManager({ needs: { energy: -1, curiosity: 0, boredom: 0, socialNeed: 0 } }),
      /needs\.energy/,
    )
    assert.throws(
      () => new StateManager({
        needs: { energy: 10, curiosity: 20, boredom: 30 } as unknown as CoreState['needs'],
      }),
      /缺少字段 socialNeed/,
    )
    assert.throws(
      () => new StateManager({ emotion: 'bored' as unknown as EmotionType }),
      /EmotionType/,
    )
    assert.throws(
      () => new StateManager({ behavior: 'dance' as unknown as CoreState['behavior'] }),
      /BehaviorState/,
    )
    assert.throws(
      () => new StateManager({
        personality: { ...DEFAULT_PERSONALITY, traits: { ...DEFAULT_PERSONALITY.traits, nightOwl: 1.2 } },
      }),
      /nightOwl/,
    )
  })

  it('initialGeneration 必须是 ≥1 的整数', () => {
    assert.throws(() => new StateManager({}, { initialGeneration: 0 }), RangeError)
    assert.throws(() => new StateManager({}, { initialGeneration: 1.5 }), RangeError)
    assert.throws(() => new StateManager({}, { initialGeneration: -2 }), RangeError)
    assert.equal(new StateManager({}, { initialGeneration: 7 }).generation, 7)
  })
})

describe('StateManager 写入与不变量', () => {
  it('apply 写入并返回新版本号，updatedAt 跟随注入时钟', () => {
    const clock = controllableClock(1_000)
    const manager = new StateManager({}, { now: clock.now })
    clock.set(2_000)
    const version = manager.apply({ bond: 55 }, 'life-tick')
    assert.equal(version, 2)
    assert.equal(manager.version, 2)
    assert.equal(manager.state.bond, 55)
    assert.equal(manager.state.updatedAt, 2_000)

    // 显式 updatedAt 优先（离线结算回填历史时刻）。
    manager.apply({ updatedAt: 123 }, 'offline-settle')
    assert.equal(manager.state.updatedAt, 123)

    // 嵌套对象整体替换。
    manager.apply({ needs: { energy: 10, curiosity: 20, boredom: 30, socialNeed: 40 } }, 'needs-tick')
    assert.deepEqual(manager.state.needs, { energy: 10, curiosity: 20, boredom: 30, socialNeed: 40 })
  })

  it('空 patch 合法：只刷新 updatedAt / version（用于标记一次结算）', () => {
    const clock = controllableClock(100)
    const manager = new StateManager({}, { now: clock.now })
    clock.set(200)
    assert.equal(manager.apply({}, 'settle-marker'), 2)
    assert.equal(manager.state.updatedAt, 200)
  })

  it('越界写入抛错且状态 / 版本不变、订阅者不收到通知（原子）', () => {
    const manager = new StateManager({ bond: 50 }, { now: () => 0 })
    const before = manager.state
    const versionBefore = manager.version
    let notified = 0
    manager.subscribe(() => { notified += 1 })

    assert.throws(() => manager.apply({ bond: 120 }, 'too-much-bond'), StateValidationError)
    assert.equal(manager.state, before)
    assert.equal(manager.version, versionBefore)
    assert.equal(manager.state.bond, 50)
    assert.equal(notified, 0)

    // 嵌套越界同样是原子的。
    assert.throws(
      () => manager.apply({ needs: { energy: 100, curiosity: 0, boredom: 0, socialNeed: 100.5 } }, 'nested-overflow'),
      /needs\.socialNeed/,
    )
    assert.equal(manager.state, before)
    assert.equal(manager.version, versionBefore)
    assert.equal(notified, 0)
  })

  it('非法写入的错误信息包含 reason 与具体字段', () => {
    const manager = new StateManager({}, { now: () => 0 })
    try {
      manager.apply({ bond: -1 }, 'life-tick-42')
      assert.fail('应当抛 StateValidationError')
    } catch (error) {
      assert.ok(error instanceof StateValidationError)
      assert.match(error.message, /life-tick-42/)
      assert.match(error.message, /bond/)
    }

    assert.throws(
      () => manager.apply({ bond: 1 }, '   '),
      (error: unknown) => error instanceof StateValidationError && /reason/.test(error.message),
    )
    assert.throws(
      () => manager.apply({ hunger: 10 } as unknown as Partial<CoreState>, 'typo-key'),
      /未知字段 hunger/,
    )
    assert.throws(
      () => manager.apply(
        { personality: { coreIdentity: DEFAULT_PERSONALITY.coreIdentity } as unknown as PersonalityProfile },
        'profile-missing-traits',
      ),
      /缺少字段 traits/,
    )
    assert.throws(
      () => manager.apply(
        { personality: { ...DEFAULT_PERSONALITY, coreIdentity: { ...DEFAULT_PERSONALITY.coreIdentity, name: '  ' } } },
        'empty-name',
      ),
      /coreIdentity\.name/,
    )
    // 失败的写入没有改变状态。
    assert.equal(manager.state.bond, 50)
    assert.equal(manager.version, 1)
  })
})

describe('StateManager 版本与代次', () => {
  it('版本号单调递增', () => {
    const manager = new StateManager({}, { now: () => 0 })
    const versions = [
      manager.apply({ bond: 51 }, 'tick-1'),
      manager.apply({ bond: 52 }, 'tick-2'),
      manager.apply({ bond: 53 }, 'tick-3'),
    ]
    assert.deepEqual(versions, [2, 3, 4])
    assert.equal(manager.version, 4)
    assert.ok((versions[1] ?? 0) > (versions[0] ?? 0))
    assert.ok((versions[2] ?? 0) > (versions[1] ?? 0))
  })

  it('generation 与 version 分离：bumpGeneration 推进两者但状态内容不变', () => {
    const manager = new StateManager({}, { now: () => 0, initialGeneration: 3 })
    assert.equal(manager.generation, 3)
    assert.equal(manager.version, 1)
    const stateBefore = manager.state

    const version = manager.bumpGeneration()
    assert.equal(manager.generation, 4)
    assert.equal(version, 2)
    assert.equal(manager.version, 2)
    // 状态内容与引用都没变：代次不是一次状态写入。
    assert.equal(manager.state, stateBefore)

    // 换代后继续写入，版本号仍单调。
    assert.equal(manager.apply({ bond: 60 }, 'after-reload'), 3)
  })
})

describe('StateManager 订阅', () => {
  it('apply 后同步通知一次，取消后不再通知（取消幂等）', () => {
    const manager = new StateManager({}, { now: () => 0 })
    const seen: Array<{ bond: number; version: number }> = []
    const unsubscribe = manager.subscribe((state, version) => {
      seen.push({ bond: state.bond, version })
    })
    manager.apply({ bond: 60 }, 'a')
    manager.apply({ bond: 61 }, 'b')
    assert.deepEqual(seen, [{ bond: 60, version: 2 }, { bond: 61, version: 3 }])

    unsubscribe()
    manager.apply({ bond: 62 }, 'c')
    assert.equal(seen.length, 2)
    unsubscribe()
    assert.equal(seen.length, 2)
    assert.equal(manager.state.bond, 62)
  })

  it('多个订阅者互不影响，单个订阅者异常不阻断其他人且状态已提交', () => {
    const manager = new StateManager({}, { now: () => 0 })
    let secondCalled = 0
    manager.subscribe(() => { throw new Error('listener-boom') })
    manager.subscribe(() => { secondCalled += 1 })

    assert.throws(
      () => manager.apply({ bond: 70 }, 'boom'),
      (error: unknown) => error instanceof AggregateError && /version=2/.test(error.message),
    )
    assert.equal(secondCalled, 1)
    // 状态已提交：调用方不能用"抛错"推断"没写入"。
    assert.equal(manager.state.bond, 70)
    assert.equal(manager.version, 2)
  })
})

describe('StateManager 不可篡改性', () => {
  it('state 与嵌套对象不可被外部就地篡改', () => {
    const manager = new StateManager({ bond: 42 }, { now: () => 0 })
    const state = manager.state
    const top = state as unknown as { bond: number; emotion: string }
    assert.throws(() => { top.bond = 0 }, TypeError)
    assert.throws(() => { top.emotion = 'angry' }, TypeError)
    const needs = state.needs as unknown as { energy: number }
    assert.throws(() => { needs.energy = 0 }, TypeError)
    const traits = state.personality.traits as unknown as { affection: number }
    assert.throws(() => { traits.affection = 1 }, TypeError)

    assert.equal(manager.state.bond, 42)
    assert.equal(manager.state.emotion, 'neutral')
    assert.equal(manager.state.needs.energy, 80)
    assert.equal(manager.state.personality.traits.affection, 0.65)
  })

  it('旧引用在写入后保持原值（不会被就地改写）', () => {
    const manager = new StateManager({ bond: 42 }, { now: () => 0 })
    const oldRef = manager.state
    manager.apply({ bond: 43 }, 'change')
    assert.equal(oldRef.bond, 42)
    assert.equal(manager.state.bond, 43)
    assert.notEqual(manager.state, oldRef)
  })

  it('传入 patch 的嵌套对象不会被冻结或被后续写入改写', () => {
    const manager = new StateManager({}, { now: () => 0 })
    const needs = { energy: 10, curiosity: 20, boredom: 30, socialNeed: 40 }
    manager.apply({ needs }, 'inject-needs')
    assert.equal(Object.isFrozen(needs), false)
    needs.energy = 99
    assert.equal(manager.state.needs.energy, 10)
  })
})

describe('StateManager 模拟时间', () => {
  it('setSimulationTime 走同一套校验与版本语义', () => {
    const manager = new StateManager({}, { now: () => 0 })
    manager.setSimulationTime(3_600_000)
    assert.equal(manager.state.simulationTimeMs, 3_600_000)
    assert.equal(manager.version, 2)

    const before = manager.state
    assert.throws(() => manager.setSimulationTime(-1), StateValidationError)
    assert.throws(() => manager.setSimulationTime(Number.NaN), StateValidationError)
    assert.equal(manager.state, before)
    assert.equal(manager.state.simulationTimeMs, 3_600_000)
    assert.equal(manager.version, 2)
  })
})
