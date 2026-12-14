// PerformanceDirector 单测：阶段 A tumble 迁移、cuddle/peek 状态表、冷却、超时、唤醒与事件输出。
// 全部使用固定 nowMs 与手工构造的 WindowLayout / CursorStillSample，不依赖墙钟或随机数。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CharacterPerformance, WindowLayout } from '../../../src/shared/contracts.js'
import type { CursorStillSample } from '../../../electron/main/input/cursor-still-tracker.js'
import {
  DEFAULT_PERFORMANCE_TIMING,
  FAST_DEV_PERFORMANCE_TIMING,
  PerformanceDirector,
  type PerformanceDirectorEvent,
  type PerformanceDirectorTick,
  type PerformanceTiming,
} from '../../../electron/main/services/performance/performance-director.js'

type ClearEvent = Extract<PerformanceDirectorEvent, { type: 'clear' }>
type PhaseEvent = Extract<PerformanceDirectorEvent, { type: 'phase' }>
type StartEvent = Extract<PerformanceDirectorEvent, { type: 'start' }>

/** 合成布局：2560×1600 物理、200% 缩放，工作区 DIP 宽 1280，中线 x=640；stage 为 1280×720。 */
const LAYOUT: WindowLayout = {
  generation: 3,
  strategy: 'A',
  displayId: 'display-1',
  scaleFactor: 2,
  screenPx: { x: 0, y: 0, width: 2560, height: 1600 },
  workPx: { x: 0, y: 0, width: 2560, height: 1504 },
  windowDip: { x: 0, y: 0, width: 1280, height: 800 },
  stageDip: { x: 0, y: 0, width: 1280, height: 720 },
  chaseDip: { x: 0, y: 0, width: 320, height: 336 },
}

/** 在 stage 内、两侧都可放下角色的光标位置（chooseCuddleTarget 选 left）。 */
const CURSOR = { x: 1_000, y: 500 } as const

function still(overrides: Partial<CursorStillSample> = {}): CursorStillSample {
  return {
    point: { x: CURSOR.x, y: CURSOR.y },
    moved: false,
    stillMs: 8_000,
    restEpoch: 1,
    isTracking: true,
    ...overrides,
  }
}

function input(overrides: Partial<PerformanceDirectorTick> = {}): PerformanceDirectorTick {
  return {
    nowMs: 1_000,
    generation: LAYOUT.generation,
    visible: true,
    mode: 'none',
    contextMenuOpen: false,
    hasBubble: false,
    activityMode: 'normal',
    proactiveEnabled: true,
    idleHideEnabled: true,
    idlePerceptionEnabled: true,
    idleSeconds: 0,
    behavior: 'idle',
    cursor: null,
    cursorStill: null,
    character: { x: 1_000, y: 400 },
    layout: LAYOUT,
    probeOrFrozen: false,
    ...overrides,
  }
}

/** 只差一次 tick 就能启动 cuddle 的基准输入（idle 5s，仍低于窥边阈值 120s）。 */
function cuddleReady(overrides: Partial<PerformanceDirectorTick> = {}): PerformanceDirectorTick {
  return input({
    idleSeconds: 5,
    cursor: { x: CURSOR.x, y: CURSOR.y },
    cursorStill: still(),
    ...overrides,
  })
}

/** 只差一次 tick 就能启动 peek 的基准输入（idle 130s，无光标）。 */
function peekReady(overrides: Partial<PerformanceDirectorTick> = {}): PerformanceDirectorTick {
  return input({ idleSeconds: 130, ...overrides })
}

type Kind = CharacterPerformance['kind']

function expectKind<K extends Kind>(plan: CharacterPerformance | null, kind: K): Extract<CharacterPerformance, { kind: K }> {
  assert.ok(plan !== null, `expected ${kind} but current is null`)
  assert.equal(plan.kind, kind)
  if (plan.kind !== kind) throw new Error(`expected ${kind}`)
  return plan as Extract<CharacterPerformance, { kind: K }>
}

/** 断言 events 恰好是一个 start，并返回其 plan。 */
function startPlan(events: readonly PerformanceDirectorEvent[]): CharacterPerformance {
  assert.equal(events.length, 1, `expected exactly one event, got ${events.map((event) => event.type).join(',')}`)
  const event = events[0]
  if (event?.type !== 'start') throw new Error(`expected start, got ${event?.type ?? 'none'}`)
  return event.plan
}

function expectStart(event: PerformanceDirectorEvent | null | undefined): StartEvent {
  if (event?.type !== 'start') throw new Error(`expected start, got ${event?.type ?? 'none'}`)
  return event
}

function expectClear(event: PerformanceDirectorEvent | null | undefined): ClearEvent {
  if (event?.type !== 'clear') throw new Error(`expected clear, got ${event?.type ?? 'none'}`)
  return event
}

function expectPhase(event: PerformanceDirectorEvent | null | undefined): PhaseEvent {
  if (event?.type !== 'phase') throw new Error(`expected phase, got ${event?.type ?? 'none'}`)
  return event
}

describe('PerformanceDirector 时间参数', () => {
  it('默认与快速开发参数固定、冻结且数值符合约定', () => {
    assert.deepEqual({ ...DEFAULT_PERFORMANCE_TIMING }, {
      cuddleStillMs: 8_000,
      cuddleInputQuietMs: 1_000,
      cuddleCooldownMs: 60_000,
      cuddleDurationMs: 9_000,
      peekIdleMs: 120_000,
      peekCooldownMs: 30_000,
      peekApproachTimeoutMs: 12_000,
      peekRetreatTimeoutMs: 4_000,
    })
    assert.deepEqual({ ...FAST_DEV_PERFORMANCE_TIMING }, {
      cuddleStillMs: 1_500,
      cuddleInputQuietMs: 600,
      cuddleCooldownMs: 3_000,
      cuddleDurationMs: 9_000,
      peekIdleMs: 5_000,
      peekCooldownMs: 3_000,
      peekApproachTimeoutMs: 4_000,
      peekRetreatTimeoutMs: 2_000,
    })
    assert.equal(Object.isFrozen(DEFAULT_PERFORMANCE_TIMING), true)
    assert.equal(Object.isFrozen(FAST_DEV_PERFORMANCE_TIMING), true)
  })

  it('构造支持部分覆盖；负数/NaN/非有限值回退默认，timing 返回冻结副本', () => {
    const director = new PerformanceDirector({
      cuddleStillMs: 1_500,
      peekIdleMs: 0,
      peekCooldownMs: -1,
      cuddleDurationMs: Number.NaN,
      peekApproachTimeoutMs: Number.POSITIVE_INFINITY,
    })
    assert.equal(director.timing.cuddleStillMs, 1_500)
    assert.equal(director.timing.peekIdleMs, 0, '0 是合法的"立即"阈值')
    assert.equal(director.timing.peekCooldownMs, 30_000)
    assert.equal(director.timing.cuddleDurationMs, 9_000)
    assert.equal(director.timing.peekApproachTimeoutMs, 12_000)
    assert.equal(Object.isFrozen(director.timing), true)
    const defaults = new PerformanceDirector()
    assert.notEqual(defaults.timing, DEFAULT_PERFORMANCE_TIMING)
    assert.deepEqual(defaults.timing, DEFAULT_PERFORMANCE_TIMING)
    assert.equal(new PerformanceDirector().current, null)
  })
})

describe('PerformanceDirector 阶段A：tumble 迁移', () => {
  it('仅 eligible 且无当前表演时启动；id 从 1 起、时长来自共享表、对象冻结', () => {
    const director = new PerformanceDirector()
    assert.equal(director.current, null)
    assert.equal(director.beginTumble(1_000, 'stagger', -1, false), null, 'ineligible 不得启动')
    assert.equal(director.current, null)
    const plan = director.beginTumble(1_000, 'stagger', -1, true)
    assert.ok(plan !== null)
    assert.deepEqual(plan, { id: 1, kind: 'tumble', severity: 'stagger', direction: -1, durationMs: 760 })
    assert.equal(director.current, plan)
    assert.equal(Object.isFrozen(plan), true)
    assert.equal(director.beginTumble(1_100, 'soft', 1, true), null, '当前已有表演时不得重入')
    assert.equal(director.current, plan, '被拒绝的重入不改变当前计划')
  })

  it('三档时长分别来自共享 tumbleDurationMs，到时长即过期', () => {
    const cases: readonly [('soft' | 'stagger' | 'tumble'), number][] = [['soft', 420], ['stagger', 760], ['tumble', 1_700]]
    for (const [severity, durationMs] of cases) {
      const director = new PerformanceDirector()
      const plan = director.beginTumble(1_000, severity, 1, true)
      assert.equal(expectKind(plan, 'tumble').durationMs, durationMs)
      assert.deepEqual(director.tick(input({ nowMs: 1_000 + durationMs - 1 })), [], `${severity} 未到时不应结束`)
      assert.equal(director.current, plan)
      const events = director.tick(input({ nowMs: 1_000 + durationMs }))
      assert.equal(events.length, 1)
      const event = expectClear(events[0])
      assert.equal(event.reason, 'expired')
      assert.equal(event.previous, plan)
      assert.equal(director.current, null)
      assert.deepEqual(director.tick(input({ nowMs: 1_000 + durationMs })), [], '重复 tick 幂等')
    }
  })

  it('tumble 不因光标移动/气泡/安静档/睡眠行为/空闲而中断', () => {
    const director = new PerformanceDirector()
    const plan = director.beginTumble(1_000, 'tumble', 1, true)
    const events = director.tick(input({
      nowMs: 2_699,
      cursor: { x: 5, y: 5 },
      cursorStill: still({ moved: true, stillMs: 0, restEpoch: 4 }),
      hasBubble: true,
      activityMode: 'quiet',
      proactiveEnabled: false,
      behavior: 'sleep',
      idleSeconds: 130,
    }))
    assert.deepEqual(events, [])
    assert.equal(director.current, plan)
  })

  it('隐藏/交互模式/菜单/探测分别清除并给出对应原因', () => {
    const cases: readonly [Partial<PerformanceDirectorTick>, string][] = [
      [{ visible: false }, 'hidden'],
      [{ mode: 'dragged' }, 'mode'],
      [{ mode: 'talking' }, 'mode'],
      [{ mode: 'chat-input' }, 'mode'],
      [{ contextMenuOpen: true }, 'menu'],
      [{ probeOrFrozen: true }, 'probe'],
    ]
    for (const [override, reason] of cases) {
      const director = new PerformanceDirector()
      const plan = director.beginTumble(1_000, 'soft', 1, true)
      const events = director.tick(input({ nowMs: 1_100, ...override }))
      assert.equal(events.length, 1)
      const event = expectClear(events[0])
      assert.equal(event.reason, reason)
      assert.equal(event.previous, plan)
      assert.equal(Object.isFrozen(event), true)
      assert.equal(events[0], event)
      assert.equal(director.current, null)
    }
  })

  it('tumble 不清 cuddle/peek 冷却，也不改动 lastCuddledEpoch；清除后恢复普通准入', () => {
    const director = new PerformanceDirector({ cuddleCooldownMs: 5_000 })
    const cuddle = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
    const cleared = director.tick(cuddleReady({ nowMs: 2_000, proactiveEnabled: false }))
    assert.equal(cleared.length, 1)
    assert.equal(expectClear(cleared[0]).reason, 'setting')
    assert.equal(cuddle.id, 1)

    // cuddle 于 2000 结束 → 冷却到 7000。tumble 期间与刚结束后都不得绕过它。
    assert.ok(director.beginTumble(2_000, 'tumble', 1, true) !== null)
    assert.deepEqual(director.tick(input({ nowMs: 2_500 })), [])
    const expired = director.tick(cuddleReady({ nowMs: 3_700, cursorStill: still({ restEpoch: 2 }) }))
    assert.equal(expired.length, 1, 'tumble 到期时 cuddle 仍在冷却，只产生 clear')
    assert.equal(expectClear(expired[0]).reason, 'expired')
    assert.deepEqual(director.tick(cuddleReady({ nowMs: 6_999, cursorStill: still({ restEpoch: 2 }) })), [], '冷却按 2000 起算')
    const restarted = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 7_000, cursorStill: still({ restEpoch: 2 }) }))), 'cuddle')
    assert.equal(restarted.id, 3, 'id 跨 tumble 单调递增（cuddle=1 → tumble=2 → cuddle=3）')
  })

  it('clear() 可立即清除 tumble 且不写冷却，之后 idle 达标即可开始 peek', () => {
    const director = new PerformanceDirector()
    const plan = director.beginTumble(1_000, 'soft', 1, true)
    const cleared = expectClear(director.clear(2_000, 'user-action'))
    assert.equal(cleared.reason, 'user-action')
    assert.equal(cleared.previous, plan)
    assert.equal(Object.isFrozen(cleared), true)
    assert.equal(Object.isFrozen(cleared.previous), true)
    assert.equal(director.clear(2_000, 'again'), null, '已清空后重复 clear 返回 null')
    assert.equal(director.current, null)
    // tumble 不写冷却：同一时刻之后满足 idle 条件即可开始 peek，id 紧接 2。
    const peek = expectKind(startPlan(director.tick(peekReady({ nowMs: 2_001 }))), 'peek')
    assert.equal(peek.id, 2)
  })
})

describe('PerformanceDirector cuddle 准入', () => {
  it('初始条件不满足时 tick 不开任何表演；满足全部条件时启动并锁定取整光标/侧/时长', () => {
    const director = new PerformanceDirector()
    assert.deepEqual(director.tick(input({ nowMs: 1_000 })), [], '初始未触发前不得开始表演')
    assert.equal(director.current, null)

    const events = director.tick(cuddleReady({ nowMs: 1_000, cursor: { x: 1_000.4, y: 500.6 } }))
    assert.equal(events.length, 1)
    const event = expectStart(events[0])
    const plan = expectKind(event.plan, 'cuddle')
    assert.deepEqual(plan, {
      id: 1,
      kind: 'cuddle',
      cursor: { x: 1_000, y: 501 },
      side: 'left',
      durationMs: 9_000,
    })
    assert.equal(Object.isFrozen(event), true)
    assert.equal(Object.isFrozen(plan), true)
    assert.equal(Object.isFrozen(plan.cursor), true)
    assert.equal(director.current, plan)

    // 光标锁定：后续光标大幅变化、光标静止样本继续增长，计划对象与 cursor 都不改写。
    const locked = director.tick(cuddleReady({
      nowMs: 1_400,
      cursor: { x: 300, y: 300 },
      cursorStill: still({ stillMs: 8_400, point: { x: 300, y: 300 } }),
    }))
    assert.deepEqual(locked, [])
    assert.equal(director.current, plan)
    assert.equal(director.current, plan, 'cuddle 期间不随后续输入改写计划')
    assert.deepEqual(expectKind(director.current, 'cuddle').cursor, { x: 1_000, y: 501 })
  })

  it('任一准入条件不满足都不启动 cuddle（窥边条件满足时优先启动 peek）', () => {
    const blocking: readonly [string, Partial<PerformanceDirectorTick>][] = [
      ['probeOrFrozen', { probeOrFrozen: true }],
      ['visible=false', { visible: false }],
      ['mode=dragged', { mode: 'dragged' }],
      ['mode=talking', { mode: 'talking' }],
      ['mode=chat-input', { mode: 'chat-input' }],
      ['contextMenuOpen', { contextMenuOpen: true }],
      ['hasBubble', { hasBubble: true }],
      ['activityMode=quiet', { activityMode: 'quiet' }],
      ['proactiveEnabled=false', { proactiveEnabled: false }],
      ['idlePerceptionEnabled=false', { idlePerceptionEnabled: false }],
      ['behavior=sleep', { behavior: 'sleep' }],
      ['cursor=null', { cursor: null }],
      ['cursorStill=null', { cursorStill: null }],
      ['cursorStill.isTracking=false', { cursorStill: still({ isTracking: false }) }],
      ['stillMs=7999', { cursorStill: still({ stillMs: 7_999 }) }],
      ['stillMs=NaN', { cursorStill: still({ stillMs: Number.NaN }) }],
      ['idleSeconds=0.999', { idleSeconds: 0.999 }],
      ['idleSeconds=120 但窥边被关闭', { idleSeconds: 120, idleHideEnabled: false }],
      ['idleSeconds=120 且窥边开启（窥边优先）', { idleSeconds: 120 }],
      ['边缘不可达', { cursor: { x: 1_000, y: 3_000 } }],
      ['光标坐标非有限', { cursor: { x: Number.NaN, y: 500 } }],
    ]
    for (const [label, override] of blocking) {
      const director = new PerformanceDirector()
      const events = director.tick(cuddleReady({ nowMs: 1_000, ...override }))
      if (label === 'idleSeconds=120 且窥边开启（窥边优先）') {
        assert.equal(events.length, 1, label)
        const plan = expectKind(expectStart(events[0]).plan, 'peek')
        assert.deepEqual(plan, { id: 1, kind: 'peek', phase: 'approach', side: 'right' })
      } else {
        assert.deepEqual(events, [], label)
        assert.equal(director.current, null, label)
      }
      assert.notEqual(director.current?.kind, 'cuddle', label)
    }
  })

  it('准入边界取等号时允许：stillMs=8000、idleSeconds=1、idleSeconds=119.999', () => {
    const cases: readonly [string, Partial<PerformanceDirectorTick>][] = [
      ['stillMs=8000', { cursorStill: still({ stillMs: 8_000 }) }],
      ['idleSeconds=1', { idleSeconds: 1 }],
      ['idleSeconds=119.999', { idleSeconds: 119.999 }],
    ]
    for (const [label, override] of cases) {
      const director = new PerformanceDirector()
      const events = director.tick(cuddleReady({ nowMs: 1_000, ...override }))
      assert.equal(events.length, 1, label)
      assert.equal(expectKind(expectStart(events[0]).plan, 'cuddle').kind, 'cuddle', label)
    }
  })

  it('角色在光标左侧时选择右侧目标（side 来自 chooseCuddleTarget）', () => {
    const director = new PerformanceDirector()
    const plan = expectKind(startPlan(director.tick(cuddleReady({
      nowMs: 1_000,
      cursor: { x: 200, y: 400 },
      cursorStill: still({ point: { x: 200, y: 400 } }),
    }))), 'cuddle')
    assert.equal(plan.side, 'right')
    assert.deepEqual(plan.cursor, { x: 200, y: 400 })
  })
})

describe('PerformanceDirector cuddle 进行中', () => {
  it('隐藏/模式/菜单/探测/设置/光标/静默输入分别按原因清除，计划对象作为 previous', () => {
    const cases: readonly [string, Partial<PerformanceDirectorTick>, string][] = [
      ['hidden', { visible: false }, 'hidden'],
      ['mode', { mode: 'talking' }, 'mode'],
      ['menu', { contextMenuOpen: true }, 'menu'],
      ['probe', { probeOrFrozen: true }, 'probe'],
      ['quiet', { activityMode: 'quiet' }, 'setting'],
      ['proactive off', { proactiveEnabled: false }, 'setting'],
      ['cursorStill null', { cursorStill: null }, 'cursor-moved'],
      ['cursor moved', { cursorStill: still({ moved: true, stillMs: 0 }) }, 'cursor-moved'],
      ['user input', { idleSeconds: 0.5 }, 'user-input'],
    ]
    for (const [label, override, reason] of cases) {
      const director = new PerformanceDirector()
      const plan = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
      const events = director.tick(cuddleReady({ nowMs: 1_500, ...override }))
      assert.equal(events.length, 1, label)
      const event = expectClear(events[0])
      assert.equal(event.reason, reason, label)
      assert.equal(event.previous, plan, label)
      assert.equal(Object.isFrozen(event), true, label)
      assert.equal(Object.isFrozen(event.previous), true, label)
      assert.equal(director.current, null, label)
    }
  })

  it('到时前保持；到达 durationMs 过期并清除（同一 epoch 不立即重入）', () => {
    const director = new PerformanceDirector({ cuddleCooldownMs: 0 })
    const plan = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
    assert.deepEqual(director.tick(cuddleReady({ nowMs: 9_999 })), [], 'elapsed=8999 未到期')
    assert.equal(director.current, plan)
    const events = director.tick(cuddleReady({ nowMs: 10_000 }))
    assert.equal(events.length, 1)
    const event = expectClear(events[0])
    assert.equal(event.reason, 'expired')
    assert.equal(event.previous, plan)
    assert.equal(director.current, null)
  })

  it('hasBubble 与 sleep 行为只阻止准入，不打断进行中的 cuddle', () => {
    const director = new PerformanceDirector()
    const plan = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
    assert.deepEqual(director.tick(cuddleReady({ nowMs: 1_500, hasBubble: true, behavior: 'sleep' })), [])
    assert.equal(director.current, plan)
  })

  it('同一连续静止时段只抱一次：清除后同 epoch 不重入，新 epoch 可再次触发（冷却为 0 时）', () => {
    const director = new PerformanceDirector({ cuddleCooldownMs: 0 })
    const first = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
    assert.equal(first.id, 1)
    const cleared = director.tick(cuddleReady({ nowMs: 10_000 }))
    assert.equal(expectClear(cleared[0]).reason, 'expired')

    // 同 epoch、静止时长继续增长、冷却为 0：仍不得重入。
    assert.deepEqual(director.tick(cuddleReady({ nowMs: 10_001, cursorStill: still({ restEpoch: 1, stillMs: 9_000 }) })), [])
    assert.equal(director.current, null)

    // 新 epoch 才允许。
    const second = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 10_002, cursorStill: still({ restEpoch: 2, stillMs: 8_000 }) }))), 'cuddle')
    assert.equal(second.id, 2)
    assert.equal(Object.isFrozen(second), true)
  })

  it('启动后同 epoch 的样本被跳过；换新 epoch 但未过冷却也跳过', () => {
    const director = new PerformanceDirector({ cuddleCooldownMs: 5_000 })
    const first = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
    assert.equal(director.clear(2_000, 'user-action')?.type, 'clear')
    assert.equal(first.id, 1)
    // 新 epoch（2）但冷却未过（到 7000）。
    assert.deepEqual(director.tick(cuddleReady({ nowMs: 6_999, cursorStill: still({ restEpoch: 2, stillMs: 9_000 }) })), [])
    // 同 epoch（1）但冷却已过（到 7000）：同样不得重入。
    assert.deepEqual(director.tick(cuddleReady({ nowMs: 7_000, cursorStill: still({ restEpoch: 1, stillMs: 9_000 }) })), [])
    const second = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 7_001, cursorStill: still({ restEpoch: 2, stillMs: 9_000 }) }))), 'cuddle')
    assert.equal(second.id, 2)
  })
})

describe('PerformanceDirector cuddle 冷却与 peek 联动', () => {
  it('clear() 立即清空并从清除时刻起算 cuddle 冷却', () => {
    const director = new PerformanceDirector({ cuddleCooldownMs: 5_000 })
    expectKind(startPlan(director.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
    const cleared = director.clear(2_000, 'user-action')
    assert.equal(cleared?.type, 'clear')
    assert.equal(expectClear(cleared).reason, 'user-action')
    assert.equal(expectClear(cleared).previous.kind, 'cuddle')
    assert.equal(director.clear(2_000, 'again'), null)
    assert.equal(director.current, null)
    assert.deepEqual(director.tick(cuddleReady({ nowMs: 6_999, cursorStill: still({ restEpoch: 2 }) })), [])
    const restarted = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 7_000, cursorStill: still({ restEpoch: 2 }) }))), 'cuddle')
    assert.equal(restarted.id, 2)
  })

  it('cuddle 被模式清除也记冷却；冷却期内不重入，之后新 epoch 可再次触发', () => {
    const director = new PerformanceDirector({ cuddleCooldownMs: 5_000 })
    expectKind(startPlan(director.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
    const cleared = director.tick(cuddleReady({ nowMs: 3_000, mode: 'talking' }))
    assert.equal(cleared.length, 1)
    assert.equal(expectClear(cleared[0]).reason, 'mode')
    assert.deepEqual(director.tick(cuddleReady({ nowMs: 7_999, cursorStill: still({ restEpoch: 2 }) })), [], '冷却从 3000 起算')
    const restarted = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 8_000, cursorStill: still({ restEpoch: 2 }) }))), 'cuddle')
    assert.equal(restarted.id, 2)
  })

  it('cuddle 达到窥边空闲阈值：先记冷却并 clear(idle-hide)，同一 tick 再 start(peek)', () => {
    const timing: Partial<PerformanceTiming> = {
      cuddleStillMs: 1_000,
      cuddleInputQuietMs: 500,
      cuddleDurationMs: 9_000,
      cuddleCooldownMs: 60_000,
      peekIdleMs: 5_000,
      peekCooldownMs: 30_000,
      peekApproachTimeoutMs: 12_000,
      peekRetreatTimeoutMs: 4_000,
    }
    const director = new PerformanceDirector(timing)
    const cuddle = expectKind(startPlan(director.tick(cuddleReady({
      nowMs: 1_000,
      idleSeconds: 1,
      cursorStill: still({ stillMs: 2_000, restEpoch: 1 }),
    }))), 'cuddle')
    assert.equal(cuddle.id, 1)

    const events = director.tick(cuddleReady({
      nowMs: 2_000,
      idleSeconds: 5.1,
      cursorStill: still({ stillMs: 3_000, restEpoch: 1 }),
    }))
    assert.deepEqual(events.map((event) => event.type), ['clear', 'start'])
    const clear = expectClear(events[0])
    assert.equal(clear.reason, 'idle-hide')
    assert.equal(clear.previous, cuddle)
    const peek = expectKind(expectStart(events[1]).plan, 'peek')
    assert.deepEqual(peek, { id: 2, kind: 'peek', phase: 'approach', side: 'right' })
    assert.equal(director.current, peek)
    assert.equal(peek.id, 2)

    // 结束 peek：先 wake 到 retreat，再回报撤回，冷却分别从各自结束时刻起算。
    assert.equal(director.wake(2_500, 'user-input')?.type, 'phase')
    const retreated = director.handlePeekRetreated(3_000, 2)
    assert.equal(expectClear(retreated).reason, 'retreated')
    assert.equal(director.current, null)

    // cuddle 冷却到 62000；peek 冷却到 33000。61999 时候选 cuddle 各项就绪仍不得启动。
    assert.deepEqual(director.tick(cuddleReady({
      nowMs: 61_999,
      idleSeconds: 1,
      cursorStill: still({ restEpoch: 2, stillMs: 9_000 }),
    })), [], 'cuddle 冷却是从 2000 的 idle-hide 起算的 60000')
    const again = expectKind(startPlan(director.tick(cuddleReady({
      nowMs: 62_000,
      idleSeconds: 1,
      cursorStill: still({ restEpoch: 2, stillMs: 9_000 }),
    }))), 'cuddle')
    assert.equal(again.id, 3)
  })

  it('cuddle 到期与窥边阈值同 tick 同时满足时：先 clear(expired)，再按准入 start(peek)', () => {
    const director = new PerformanceDirector({
      cuddleStillMs: 1_000,
      cuddleInputQuietMs: 500,
      cuddleDurationMs: 1_000,
      cuddleCooldownMs: 0,
      peekIdleMs: 5_000,
      peekCooldownMs: 0,
    })
    expectKind(startPlan(director.tick(cuddleReady({
      nowMs: 1_000,
      idleSeconds: 1,
      cursorStill: still({ stillMs: 2_000, restEpoch: 1 }),
    }))), 'cuddle')
    const events = director.tick(cuddleReady({
      nowMs: 2_000,
      idleSeconds: 6,
      cursorStill: still({ stillMs: 3_000, restEpoch: 1 }),
    }))
    assert.deepEqual(events.map((event) => event.type), ['clear', 'start'])
    assert.equal(expectClear(events[0]).reason, 'expired')
    const peek = expectKind(expectStart(events[1]).plan, 'peek')
    assert.equal(peek.id, 2)
    assert.equal(peek.phase, 'approach')
  })
})

describe('PerformanceDirector peek 准入与侧选择', () => {
  it('idleSeconds 达到阈值时启动 peek：安静档/关闭主动抱鼠标不影响；plan 冻结且重复 tick 幂等', () => {
    const director = new PerformanceDirector()
    assert.deepEqual(director.tick(input({ nowMs: 1_000, idleSeconds: 119.999 })), [])
    assert.equal(director.current, null)
    const events = director.tick(input({
      nowMs: 2_000,
      idleSeconds: 120,
      activityMode: 'quiet',
      proactiveEnabled: false,
    }))
    assert.equal(events.length, 1)
    const event = expectStart(events[0])
    const plan = expectKind(event.plan, 'peek')
    assert.deepEqual(plan, { id: 1, kind: 'peek', phase: 'approach', side: 'right' })
    assert.equal(Object.isFrozen(event), true)
    assert.equal(Object.isFrozen(plan), true)
    assert.equal(director.current, plan)
    assert.deepEqual(director.tick(input({ nowMs: 2_000, idleSeconds: 120, activityMode: 'quiet', proactiveEnabled: false })), [])
    assert.equal(director.current, plan, '相同状态重复 tick 不重复触发')
  })

  it('peek 准入被阻止时不启动', () => {
    const blocking: readonly [string, Partial<PerformanceDirectorTick>][] = [
      ['probeOrFrozen', { probeOrFrozen: true }],
      ['visible=false', { visible: false }],
      ['mode=dragged', { mode: 'dragged' }],
      ['mode=talking', { mode: 'talking' }],
      ['mode=chat-input', { mode: 'chat-input' }],
      ['contextMenuOpen', { contextMenuOpen: true }],
      ['hasBubble', { hasBubble: true }],
      ['idlePerceptionEnabled=false', { idlePerceptionEnabled: false }],
      ['idleHideEnabled=false', { idleHideEnabled: false }],
      ['behavior=sleep', { behavior: 'sleep' }],
      ['idleSeconds=119.999', { idleSeconds: 119.999 }],
    ]
    for (const [label, override] of blocking) {
      const director = new PerformanceDirector()
      assert.deepEqual(director.tick(peekReady({ nowMs: 1_000, ...override })), [], label)
      assert.equal(director.current, null, label)
    }
  })

  it('按角色与工作区中线关系选侧；平局交替上次一侧；options.lastPeekSide 可预置', () => {
    const director = new PerformanceDirector({ peekCooldownMs: 0 })
    const tieX = LAYOUT.workPx.width / LAYOUT.scaleFactor / 2 // 640

    const endPeek = (id: number, at: number): void => {
      assert.equal(director.wake(at, 'user-return')?.type, 'phase')
      const cleared = director.handlePeekRetreated(at + 10, id)
      assert.equal(expectClear(cleared).reason, 'retreated')
    }

    let plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000, character: { x: 100, y: 400 } }))), 'peek')
    assert.equal(plan.side, 'left', '中线左侧 → left')
    assert.equal(plan.id, 1)
    endPeek(1, 1_100)

    plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 2_000, character: { x: 1_000, y: 400 } }))), 'peek')
    assert.equal(plan.side, 'right', '中线右侧 → right')
    assert.equal(plan.id, 2)
    endPeek(2, 2_100)

    plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 3_000, character: { x: tieX, y: 400 } }))), 'peek')
    assert.equal(plan.side, 'left', '平局且上次 right → left')
    assert.equal(plan.id, 3)
    endPeek(3, 3_100)

    plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 4_000, character: { x: tieX, y: 400 } }))), 'peek')
    assert.equal(plan.side, 'right', '平局且上次 left → right')
    assert.equal(plan.id, 4)
    endPeek(4, 4_100)

    plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 5_000, character: { x: tieX, y: 400 } }))), 'peek')
    assert.equal(plan.side, 'left', '再次平局 → 交替回 left')
    assert.equal(plan.id, 5)
    endPeek(5, 5_100)

    // 非平局不会"交替"：上次 left，x=100 仍选 left，并更新 lastPeekSide 为 left。
    plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 6_000, character: { x: 100, y: 400 } }))), 'peek')
    assert.equal(plan.side, 'left')
    endPeek(6, 6_100)
    plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 7_000, character: { x: tieX, y: 400 } }))), 'peek')
    assert.equal(plan.side, 'right', '上次 left → 平局取 right')
    endPeek(7, 7_100)

    const seededRight = new PerformanceDirector({ peekCooldownMs: 0 }, { lastPeekSide: 'right' })
    assert.equal(expectKind(startPlan(seededRight.tick(peekReady({ nowMs: 1_000, character: { x: tieX, y: 400 } }))), 'peek').side, 'left')
    const seededLeft = new PerformanceDirector({ peekCooldownMs: 0 }, { lastPeekSide: 'left' })
    assert.equal(expectKind(startPlan(seededLeft.tick(peekReady({ nowMs: 1_000, character: { x: tieX, y: 400 } }))), 'peek').side, 'right')
    const unseeded = new PerformanceDirector({ peekCooldownMs: 0 })
    assert.equal(expectKind(startPlan(unseeded.tick(peekReady({ nowMs: 1_000, character: { x: tieX, y: 400 } }))), 'peek').side, 'left')
  })
})

describe('PerformanceDirector peek 进行中与阶段迁移', () => {
  it('approach 超时转 retreat（同 id、重新计时、不记冷却）；retreat 超时清空并记冷却', () => {
    const director = new PerformanceDirector({ peekCooldownMs: 30_000 })
    const approach = expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    assert.deepEqual(director.tick(peekReady({ nowMs: 12_999 })), [], 'approach 未超时')
    assert.equal(director.current, approach)

    const events = director.tick(peekReady({ nowMs: 13_000 }))
    assert.equal(events.length, 1)
    const phase = expectPhase(events[0])
    assert.equal(phase.from, 'approach')
    assert.equal(phase.to, 'retreat')
    assert.equal(phase.reason, 'approach-timeout')
    assert.equal(phase.plan.id, 1)
    assert.equal(phase.plan.phase, 'retreat')
    assert.equal(phase.plan.side, 'right')
    assert.notEqual(phase.plan, approach)
    assert.equal(approach.phase, 'approach', '旧计划对象保持不可变')
    assert.equal(director.current, phase.plan)
    assert.equal(Object.isFrozen(phase), true)
    assert.equal(Object.isFrozen(phase.plan), true)
    assert.equal(director.wake(13_500, 'anything'), null, 'retreat 阶段 wake 幂等返回 null')

    // retreat 阶段忽略用户输入/设置关闭，不产生新事件；只等 Renderer 回报或超时。
    assert.deepEqual(director.tick(input({
      nowMs: 13_500,
      idleSeconds: 0,
      idleHideEnabled: false,
      idlePerceptionEnabled: false,
      cursorStill: still({ moved: true, stillMs: 0, restEpoch: 2 }),
      cursor: { x: 500, y: 500 },
    })), [])
    assert.equal(director.current, phase.plan)

    assert.deepEqual(director.tick(peekReady({ nowMs: 16_999 })), [], 'retreat 超时从 wake 时刻 13000 起算')
    const cleared = director.tick(peekReady({ nowMs: 17_000 }))
    assert.equal(cleared.length, 1)
    const clear = expectClear(cleared[0])
    assert.equal(clear.reason, 'retreat-timeout')
    assert.equal(clear.previous, phase.plan)
    assert.equal(director.current, null)

    // 冷却从清除时刻 17000 起算 30000：46999 仍阻止，47000 重新开始（新 id）。
    assert.deepEqual(director.tick(peekReady({ nowMs: 46_999 })), [])
    const restarted = expectKind(startPlan(director.tick(peekReady({ nowMs: 47_000 }))), 'peek')
    assert.equal(restarted.id, 2)
  })

  it('arrived 仅匹配 id 且处于 approach 时切 hidden；hidden 无期限，空闲跌破阈值时唤醒为 user-return', () => {
    const director = new PerformanceDirector()
    const approach = expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    assert.equal(director.handlePeekArrived(2_000, 99), null, 'id 不匹配忽略')
    assert.equal(director.handlePeekArrived(2_000, 0), null)
    assert.equal(director.handlePeekRetreated(2_000, 1), null, 'approach 阶段不接受 retreated')
    assert.equal(director.current, approach)

    const arrived = director.handlePeekArrived(5_000, 1)
    const phase = expectPhase(arrived)
    assert.equal(phase.from, 'approach')
    assert.equal(phase.to, 'hidden')
    assert.equal(phase.plan.id, 1)
    assert.equal(phase.plan.phase, 'hidden')
    assert.notEqual(phase.plan, approach)
    assert.equal(director.current, phase.plan)
    assert.equal(Object.isFrozen(phase), true)
    assert.equal(director.handlePeekArrived(5_100, 1), null, 'hidden 阶段重复 arrived 忽略')
    assert.deepEqual(director.tick(peekReady({ nowMs: 8_000 })), [], 'hidden 阶段保持')
    assert.deepEqual(director.tick(peekReady({ nowMs: 30_000 })), [], 'hidden 没有到时期限')
    assert.equal(director.current, phase.plan)

    const woke = director.tick(input({ nowMs: 31_000, idleSeconds: 4 }))
    assert.equal(woke.length, 1)
    const wake = expectPhase(woke[0])
    assert.equal(wake.from, 'hidden')
    assert.equal(wake.to, 'retreat')
    assert.equal(wake.reason, 'user-return')
    assert.equal(wake.plan.id, 1)
    assert.equal(wake.plan.phase, 'retreat')
    assert.equal(director.current, wake.plan)

    // retreat 超时从 wake 时刻 31000 起算。
    assert.deepEqual(director.tick(peekReady({ nowMs: 34_999 })), [])
    const cleared = director.tick(peekReady({ nowMs: 35_000 }))
    assert.equal(cleared.length, 1)
    assert.equal(expectClear(cleared[0]).reason, 'retreat-timeout')
    assert.equal(expectClear(cleared[0]).previous, wake.plan)
  })

  it('approach 因光标移动唤醒为 user-input，hidden 因光标移动唤醒为 user-return（同 id）', () => {
    for (const phase of ['approach', 'hidden'] as const) {
      const director = new PerformanceDirector({ peekCooldownMs: 0 })
      expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
      if (phase === 'hidden') {
        assert.equal(expectPhase(director.handlePeekArrived(1_500, 1)).to, 'hidden')
      }
      const events = director.tick(input({
        nowMs: 2_000,
        idleSeconds: 130,
        cursorStill: still({ moved: true, stillMs: 0, restEpoch: 5 }),
        cursor: { x: 100, y: 100 },
      }))
      assert.equal(events.length, 1, phase)
      const event = expectPhase(events[0])
      assert.equal(event.from, phase)
      assert.equal(event.to, 'retreat')
      assert.equal(event.reason, phase === 'approach' ? 'user-input' : 'user-return')
      assert.equal(event.plan.id, 1)
      assert.equal(event.plan.phase, 'retreat')
    }
  })

  it('approach：空闲跌破阈值也唤醒为 user-input；用户输入优先于到达超时', () => {
    const first = new PerformanceDirector({ peekCooldownMs: 0 })
    expectKind(startPlan(first.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    const inputEvent = first.tick(input({ nowMs: 1_500, idleSeconds: 2 }))
    assert.equal(inputEvent.length, 1)
    const wake = expectPhase(inputEvent[0])
    assert.equal(wake.from, 'approach')
    assert.equal(wake.to, 'retreat')
    assert.equal(wake.reason, 'user-input')
    assert.equal(wake.plan.id, 1)

    const second = new PerformanceDirector({ peekCooldownMs: 0 })
    expectKind(startPlan(second.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    // 同时满足"到达超时"和"用户回来"：先判用户输入。
    const both = second.tick(input({ nowMs: 13_000, idleSeconds: 3 }))
    assert.equal(both.length, 1)
    assert.equal(expectPhase(both[0]).reason, 'user-input')
  })

  it('approach/hidden 在空闲感知或空闲躲藏被关闭时唤醒为 setting；retreat 阶段等待 Renderer 回报', () => {
    for (const phase of ['approach', 'hidden'] as const) {
      for (const override of [{ idleHideEnabled: false }, { idlePerceptionEnabled: false }] as const) {
        const label = `${phase} ${JSON.stringify(override)}`
        const director = new PerformanceDirector({ peekCooldownMs: 0 })
        expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
        if (phase === 'hidden') {
          assert.equal(expectPhase(director.handlePeekArrived(1_500, 1)).to, 'hidden')
        }
        const events = director.tick(input({ nowMs: 2_000, idleSeconds: 130, ...override }))
        assert.equal(events.length, 1, label)
        const event = expectPhase(events[0])
        assert.equal(event.from, phase, label)
        assert.equal(event.to, 'retreat', label)
        assert.equal(event.reason, 'setting', label)
        assert.equal(event.plan.id, 1, label)
        assert.equal(director.current, event.plan, label)

        // retreat 阶段设置仍关闭：不再产生事件，等 Renderer 回报或超时。
        assert.deepEqual(director.tick(input({ nowMs: 2_100, idleSeconds: 130, ...override })), [], label)
        assert.equal(director.current, event.plan, label)
        const cleared = director.handlePeekRetreated(2_200, 1)
        assert.equal(expectClear(cleared).reason, 'retreated', label)
        assert.equal(director.current, null, label)
      }
    }
  })

  it('quiet 档/关闭主动抱鼠标不会打断进行中的 peek；hasBubble 与 sleep 行为也不打断', () => {
    const director = new PerformanceDirector()
    const plan = expectKind(startPlan(director.tick(peekReady({
      nowMs: 1_000,
      activityMode: 'quiet',
      proactiveEnabled: false,
    }))), 'peek')
    assert.deepEqual(director.tick(peekReady({
      nowMs: 1_500,
      activityMode: 'quiet',
      proactiveEnabled: false,
      hasBubble: true,
      behavior: 'sleep',
    })), [])
    assert.equal(director.current, plan)
  })

  it('handlePeekRetreated 仅匹配 id 且处于 retreat 时清空并记冷却；不匹配忽略', () => {
    const director = new PerformanceDirector({ peekCooldownMs: 5_000 })
    expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    assert.equal(director.handlePeekRetreated(1_500, 1), null, 'approach 阶段忽略')
    const wake = expectPhase(director.wake(2_000, 'user-input'))
    assert.equal(director.handlePeekRetreated(2_500, 2), null, 'id 不匹配忽略')
    assert.equal(director.handlePeekRetreated(2_500, 0), null)
    assert.equal(director.current, wake.plan)

    const cleared = director.handlePeekRetreated(3_000, 1)
    const event = expectClear(cleared)
    assert.equal(event.reason, 'retreated')
    assert.equal(event.previous, wake.plan)
    assert.equal(Object.isFrozen(event), true)
    assert.equal(director.current, null)
    assert.equal(director.handlePeekRetreated(3_001, 1), null, '清空后旧 id 不再生效')

    assert.deepEqual(director.tick(peekReady({ nowMs: 7_999 })), [], '冷却从 3000 起算')
    const restarted = expectKind(startPlan(director.tick(peekReady({ nowMs: 8_000 }))), 'peek')
    assert.equal(restarted.id, 2)
  })

  it('wake 不记冷却：冷却从最终 handlePeekRetreated 时刻起算', () => {
    const director = new PerformanceDirector({ peekCooldownMs: 30_000 })
    expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    const wake = expectPhase(director.wake(13_000, 'user-input'))
    assert.equal(wake.to, 'retreat')
    assert.equal(expectClear(director.handlePeekRetreated(13_100, 1)).reason, 'retreated')
    assert.deepEqual(director.tick(peekReady({ nowMs: 43_099 })), [], '距 wake 超 30000 但距清除仅 29999，仍冷却')
    const restarted = expectKind(startPlan(director.tick(peekReady({ nowMs: 43_100 }))), 'peek')
    assert.equal(restarted.id, 2)
  })

  it('wake 对 retreat/非 peek/空状态返回 null 且幂等，不重置 retreat 计时', () => {
    const director = new PerformanceDirector({ peekCooldownMs: 0 })
    assert.equal(director.wake(1_000, 'x'), null, '空状态')
    const tumble = director.beginTumble(1_000, 'tumble', 1, true)
    assert.equal(director.wake(1_100, 'x'), null, 'tumble 不是 peek')
    assert.equal(director.current, tumble, 'wake 不改动非 peek 计划')
    director.clear(1_200, 'x')

    expectKind(startPlan(director.tick(peekReady({ nowMs: 2_000 }))), 'peek')
    const wake = expectPhase(director.wake(10_000, 'user-return'))
    assert.equal(wake.plan.phase, 'retreat')
    assert.equal(director.wake(11_000, 'again'), null, 'retreat 阶段幂等返回 null')
    assert.equal(director.current, wake.plan)
    // retreat 超时仍从第一次 wake 的 10000 起算，而不是被后续 wake 重置。
    assert.deepEqual(director.tick(peekReady({ nowMs: 13_999 })), [])
    const cleared = director.tick(peekReady({ nowMs: 14_000 }))
    assert.equal(cleared.length, 2, 'peek 冷却为 0：清除 retreat 的同一 tick 按准入再次启动 peek')
    const clearEvent = expectClear(cleared[0])
    assert.equal(clearEvent.reason, 'retreat-timeout')
    assert.equal(clearEvent.previous, wake.plan)
    const restarted = expectKind(expectStart(cleared[1]).plan, 'peek')
    assert.equal(restarted.id, 3, 'tumble=1 已用，本次 peek=2，重开 peek=3')
    assert.equal(restarted.phase, 'approach')
  })

  it('approach/hidden 被隐藏、模式、菜单、探测清除时记 peek 冷却，从清除时刻起算', () => {
    const cases: readonly [Partial<PerformanceDirectorTick>, string][] = [
      [{ visible: false }, 'hidden'],
      [{ mode: 'talking' }, 'mode'],
      [{ contextMenuOpen: true }, 'menu'],
      [{ probeOrFrozen: true }, 'probe'],
    ]
    for (const [override, reason] of cases) {
      const director = new PerformanceDirector({ peekCooldownMs: 30_000 })
      const plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
      const events = director.tick(input({ nowMs: 5_000, idleSeconds: 130, ...override }))
      assert.equal(events.length, 1, reason)
      const event = expectClear(events[0])
      assert.equal(event.reason, reason)
      assert.equal(event.previous, plan)
      assert.equal(director.current, null)

      assert.deepEqual(director.tick(peekReady({ nowMs: 34_999 })), [], `${reason}: 冷却从 5000 起算`)
      const restarted = expectKind(startPlan(director.tick(peekReady({ nowMs: 35_000 }))), 'peek')
      assert.equal(restarted.id, 2)
    }
  })

  it('hidden 阶段被安全清除（不可见）时也记冷却，且从清除时刻而非到达时刻起算', () => {
    const director = new PerformanceDirector({ peekCooldownMs: 10_000 })
    expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    const hidden = expectPhase(director.handlePeekArrived(2_000, 1))
    assert.equal(hidden.plan.phase, 'hidden')
    assert.deepEqual(director.tick(peekReady({ nowMs: 8_000 })), [], 'hidden 无期限')

    const events = director.tick(input({ nowMs: 12_000, visible: false, idleSeconds: 130 }))
    assert.equal(events.length, 1)
    const clear = expectClear(events[0])
    assert.equal(clear.reason, 'hidden')
    assert.equal(clear.previous, hidden.plan)
    assert.equal(director.current, null)

    assert.deepEqual(director.tick(peekReady({ nowMs: 21_999 })), [], '距到达已超冷却但距清除仅 9999，仍应冷却')
    const restarted = expectKind(startPlan(director.tick(peekReady({ nowMs: 22_000 }))), 'peek')
    assert.equal(restarted.id, 2)
  })

  it('clear() 对 peek 立即清空并从清除时刻起算 peek 冷却', () => {
    const director = new PerformanceDirector({ peekCooldownMs: 4_000 })
    const plan = expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    const cleared = director.clear(2_000, 'recall')
    const event = expectClear(cleared)
    assert.equal(event.reason, 'recall')
    assert.equal(event.previous, plan)
    assert.equal(director.clear(2_000, 'again'), null)
    assert.equal(director.current, null)

    assert.deepEqual(director.tick(peekReady({ nowMs: 5_999 })), [])
    const restarted = expectKind(startPlan(director.tick(peekReady({ nowMs: 6_000 }))), 'peek')
    assert.equal(restarted.id, 2)
  })
})

describe('PerformanceDirector id 单调与整体幂等', () => {
  it('id 跨 tumble/cuddle/peek 单调递增；peek 阶段切换保持同一 id', () => {
    const director = new PerformanceDirector({ cuddleCooldownMs: 0, peekCooldownMs: 0 })
    const tumble = director.beginTumble(1_000, 'soft', 1, true)
    assert.equal(tumble?.id, 1)
    const expired = director.tick(input({ nowMs: 1_420 }))
    assert.equal(expired.length, 1)
    assert.equal(expectClear(expired[0]).reason, 'expired')

    const cuddle = expectKind(startPlan(director.tick(cuddleReady({ nowMs: 2_000 }))), 'cuddle')
    assert.equal(cuddle.id, 2)
    assert.equal(expectClear(director.clear(2_500, 'user-action')).previous, cuddle)

    const peek = expectKind(startPlan(director.tick(peekReady({ nowMs: 3_000 }))), 'peek')
    assert.equal(peek.id, 3)
    const arrived = expectPhase(director.handlePeekArrived(3_500, 3))
    assert.equal(arrived.plan.id, 3)
    const woke = expectPhase(director.wake(3_600, 'user-input'))
    assert.equal(woke.plan.id, 3)
    const cleared = expectClear(director.handlePeekRetreated(3_700, 3))
    assert.equal(cleared.previous.id, 3)

    const secondTumble = director.beginTumble(4_000, 'tumble', -1, true)
    assert.equal(secondTumble?.id, 4)
    assert.deepEqual(director.tick(input({ nowMs: 5_000 })), [])
    assert.equal(expectClear(director.clear(5_100, 'user-action')).previous, secondTumble)

    const peekAgain = expectKind(startPlan(director.tick(peekReady({ nowMs: 5_200 }))), 'peek')
    assert.equal(peekAgain.id, 5)
  })

  it('clear() 在无当前表演时返回 null；重复 clear 不重复产生事件', () => {
    const director = new PerformanceDirector()
    assert.equal(director.clear(1_000, 'none'), null)
    expectKind(startPlan(director.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    assert.equal(director.clear(1_500, 'first')?.type, 'clear')
    assert.equal(director.clear(1_600, 'second'), null)
    assert.equal(director.current, null)
  })

  it('相同状态重复 tick 幂等：start 只触发一次，进行中不产生重复事件，清除不重复', () => {
    const peekDirector = new PerformanceDirector()
    const started = expectKind(startPlan(peekDirector.tick(peekReady({ nowMs: 1_000 }))), 'peek')
    assert.deepEqual(peekDirector.tick(peekReady({ nowMs: 1_000 })), [])
    assert.equal(peekDirector.current, started)

    const cuddleDirector = new PerformanceDirector()
    const cuddle = expectKind(startPlan(cuddleDirector.tick(cuddleReady({ nowMs: 1_000 }))), 'cuddle')
    assert.deepEqual(cuddleDirector.tick(cuddleReady({ nowMs: 1_000 })), [])
    assert.deepEqual(cuddleDirector.tick(cuddleReady({ nowMs: 1_000 })), [])
    assert.equal(cuddleDirector.current, cuddle)

    // 清除后再用同一 tick 输入重复调用：不会再次 start（同 epoch 且冷却中）。
    const cleared = cuddleDirector.tick(cuddleReady({ nowMs: 2_000, mode: 'talking' }))
    assert.equal(expectClear(cleared[0]).reason, 'mode')
    assert.deepEqual(cuddleDirector.tick(cuddleReady({ nowMs: 2_000, mode: 'talking' })), [])
    assert.equal(cuddleDirector.current, null)

    const tumbleDirector = new PerformanceDirector()
    const tumble = tumbleDirector.beginTumble(1_000, 'stagger', 1, true)
    assert.deepEqual(tumbleDirector.tick(input({ nowMs: 1_500 })), [])
    const expired = tumbleDirector.tick(input({ nowMs: 1_760 }))
    assert.equal(expectClear(expired[0]).reason, 'expired')
    assert.equal(tumbleDirector.current, null)
    assert.deepEqual(tumbleDirector.tick(input({ nowMs: 1_760 })), [])
    assert.equal(tumble !== null, true)
  })
})
