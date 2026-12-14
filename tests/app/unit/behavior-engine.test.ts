// BehaviorEngine 的确定性单元测试（SPECIFICATION 9.1–9.5）。
// 覆盖验收重点：唯一状态机与默认映射、非法值拒绝、最短持续、切换余量、冷却与重复惩罚、
// 用户操作优先、滑动窗口限流、快照往返、以及 1000 步长跑不崩/不抖动。
// 所有断言都基于注入的 simTimeMs 与固定种子，不依赖真实时钟。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BehaviorState, CharacterAction, EmotionType, InteractionMode } from '../../../src/shared/contracts.js'
import {
  BEHAVIOR_BASE_WEIGHTS,
  BEHAVIOR_STATES,
  BehaviorEngine,
  CALM_RUNTIME_BEHAVIOR_CONFIG,
  DEFAULT_BEHAVIOR_ENGINE_CONFIG,
  behaviorAction,
  isBehaviorState,
  scoreBehaviorState,
  type BehaviorDecision,
  type BehaviorEngineConfig,
  type BehaviorInputs,
} from '../../../electron/main/services/behavior/behavior-engine.js'

// ---------------------------------------------------------------- 测试夹具

type InputOverrides = Partial<Omit<BehaviorInputs, 'needs'>> & {
  needs?: Partial<BehaviorInputs['needs']>
}

const DEFAULT_PERSONALITY: BehaviorInputs['personality'] = {
  playfulness: 0.5,
  affection: 0.5,
  independence: 0.5,
  nightOwl: 0.2,
}

function makeInputs(overrides: InputOverrides = {}): BehaviorInputs {
  const needs = {
    energy: 60,
    curiosity: 40,
    boredom: 30,
    socialNeed: 30,
    ...overrides.needs,
  }
  return {
    simTimeMs: overrides.simTimeMs ?? 0,
    needs,
    emotion: overrides.emotion ?? 'neutral',
    emotionIntensity: overrides.emotionIntensity ?? 0.5,
    interactionMode: overrides.interactionMode ?? 'none',
    hourOfDay: overrides.hourOfDay ?? 12,
    userReturned: overrides.userReturned ?? false,
    personality: overrides.personality ?? DEFAULT_PERSONALITY,
  }
}

const ZERO_MIN_DURATION: Record<BehaviorState, number> = {
  idle: 0,
  wander: 0,
  explore: 0,
  play: 0,
  rest: 0,
  sleep: 0,
  approach: 0,
}

const ZERO_COOLDOWN: Record<BehaviorState, number> = {
  idle: 0,
  wander: 0,
  explore: 0,
  play: 0,
  rest: 0,
  sleep: 0,
  approach: 0,
}

function makeConfig(overrides: Partial<BehaviorEngineConfig> = {}): BehaviorEngineConfig {
  const base = DEFAULT_BEHAVIOR_ENGINE_CONFIG
  return {
    ...base,
    ...overrides,
    minDurationMs: overrides.minDurationMs ?? base.minDurationMs,
    cooldowns: overrides.cooldowns ?? base.cooldowns,
    repeatPenalty: overrides.repeatPenalty ?? base.repeatPenalty,
    thresholds: overrides.thresholds ?? base.thresholds,
  }
}

/** mulberry32：可复现的伪随机源，用于验证"随机性只来自注入 rng"。 */
function seededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

function scoreOf(decision: BehaviorDecision, state: BehaviorState): number {
  const entry = decision.scores.find((item) => item.state === state)
  if (entry === undefined) throw new Error(`评分列表缺少 ${state}`)
  return entry.score
}

const EMOTION_CYCLE: readonly EmotionType[] = [
  'happy',
  'sad',
  'angry',
  'shy',
  'sleepy',
  'curious',
  'excited',
  'neutral',
]

function emotionAt(step: number): EmotionType {
  const emotion = EMOTION_CYCLE[step % EMOTION_CYCLE.length]
  return emotion ?? 'neutral'
}

/** 固定种子 + 固定输入序列跑 60 步，返回状态序列；两次调用必须完全一致。 */
function runSixtySteps(seed: number): BehaviorState[] {
  const engine = new BehaviorEngine(undefined, seededRng(seed))
  const states: BehaviorState[] = []
  for (let step = 0; step < 60; step += 1) {
    const decision = engine.update(makeInputs({
      simTimeMs: step * 500,
      needs: {
        energy: 55 + 40 * Math.sin(step / 5),
        curiosity: 50 + 40 * Math.sin(step / 7 + 1),
        boredom: 50 + 40 * Math.sin(step / 9 + 2),
        socialNeed: 50 + 40 * Math.sin(step / 11 + 3),
      },
      emotion: emotionAt(step),
      emotionIntensity: 0.6,
      hourOfDay: 20,
    }))
    states.push(decision.state)
  }
  return states
}

// ---------------------------------------------------------------- 初始状态与映射

describe('BehaviorEngine 初始状态与动作映射', () => {
  it('新引擎初始状态为 idle，默认动作为 idle', () => {
    const engine = new BehaviorEngine()
    assert.equal(engine.state, 'idle')
    assert.equal(behaviorAction(engine.state), 'idle')
  })

  it('BehaviorState → CharacterAction 映射与 SPEC 9.1 完全一致', () => {
    const expected: Record<BehaviorState, CharacterAction> = {
      idle: 'idle',
      wander: 'walk',
      explore: 'look',
      play: 'play',
      rest: 'stretch',
      sleep: 'sleep',
      approach: 'walk',
    }
    for (const state of BEHAVIOR_STATES) {
      assert.equal(behaviorAction(state), expected[state])
    }
  })
})

// ---------------------------------------------------------------- 确定性

describe('BehaviorEngine 确定性', () => {
  it('固定种子下 60 步状态序列两次运行完全一致', () => {
    const first = runSixtySteps(7)
    const second = runSixtySteps(7)
    assert.equal(first.length, 60)
    assert.deepEqual(second, first)
    // 防止"永远 idle"这种假复现：序列里必须真的出现过切换。
    assert.ok(new Set(first).size >= 2)
  })

  it('同一输入反复调用不会每步来回切换', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0 }))
    const switchSteps: number[] = []
    let lastSwitchStep = -99
    for (let step = 0; step < 40; step += 1) {
      const decision = engine.update(makeInputs({
        simTimeMs: step * 500,
        needs: { energy: 70, curiosity: 80, boredom: 60, socialNeed: 40 },
        hourOfDay: 16,
      }))
      if (!decision.changed) continue
      // 最短持续（最小 2000ms）意味着两次自主切换至少间隔 4 个 500ms 步。
      assert.ok(step - lastSwitchStep >= 4, `第 ${step} 步与上次切换间隔过短`)
      lastSwitchStep = step
      switchSteps.push(step)
    }
    assert.ok(switchSteps.length > 0)
  })
})

// ---------------------------------------------------------------- 需求驱动评分

describe('BehaviorEngine 需求驱动评分', () => {
  it('energy < 20 时 sleep 评分排第一，并在最短持续结束后真正入睡', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0, cooldowns: ZERO_COOLDOWN }))
    const lowEnergy = makeInputs({
      needs: { energy: 12, curiosity: 30, boredom: 30, socialNeed: 30 },
      hourOfDay: 14,
    })
    const first = engine.update(lowEnergy)
    assert.equal(first.changed, false)
    assert.equal(first.reason, 'min-duration')
    assert.equal(first.scores[0]?.state, 'sleep')

    const later = engine.update({ ...lowEnergy, simTimeMs: 2_500 })
    assert.equal(later.changed, true)
    assert.equal(later.state, 'sleep')
    assert.equal(later.action, 'sleep')
    assert.equal(later.reason, 'need-sleep')
  })

  it('curiosity > 70 时 explore 评分排第一', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0 }))
    const decision = engine.update(makeInputs({
      simTimeMs: 3_000,
      needs: { energy: 70, curiosity: 90, boredom: 20, socialNeed: 20 },
      hourOfDay: 10,
    }))
    assert.equal(decision.scores[0]?.state, 'explore')
    assert.ok(scoreOf(decision, 'explore') > scoreOf(decision, 'play'))
  })

  it('boredom > 70 时 play 评分排第一', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0 }))
    const decision = engine.update(makeInputs({
      simTimeMs: 3_000,
      needs: { energy: 70, curiosity: 30, boredom: 90, socialNeed: 20 },
      hourOfDay: 16,
    }))
    assert.equal(decision.scores[0]?.state, 'play')
    assert.ok(scoreOf(decision, 'play') > scoreOf(decision, 'explore'))
  })

  it('socialNeed > 70 时 approach 评分排第一', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0 }))
    const decision = engine.update(makeInputs({
      simTimeMs: 3_000,
      needs: { energy: 70, curiosity: 20, boredom: 20, socialNeed: 90 },
      hourOfDay: 20,
    }))
    assert.equal(decision.scores[0]?.state, 'approach')
    assert.ok(scoreOf(decision, 'approach') > scoreOf(decision, 'play'))
  })

  it('用户刚回来（环境影响）显著提升 approach 权重', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0 }))
    const decision = engine.update(makeInputs({
      simTimeMs: 3_000,
      needs: { energy: 70, curiosity: 20, boredom: 20, socialNeed: 40 },
      hourOfDay: 20,
      userReturned: true,
    }))
    assert.equal(decision.scores[0]?.state, 'approach')
    assert.ok(scoreOf(decision, 'approach') > scoreOf(decision, 'wander'))
  })

  it('评分公式每一项都可单独断言', () => {
    const neutral = makeInputs({ hourOfDay: 15 })
    const calm = scoreBehaviorState('explore', neutral)
    const curious = scoreBehaviorState('explore', makeInputs({
      hourOfDay: 15,
      needs: { energy: 60, curiosity: 90, boredom: 20, socialNeed: 20 },
    }))
    assert.equal(calm.base, BEHAVIOR_BASE_WEIGHTS.explore)
    assert.ok(curious.needs > calm.needs)

    assert.equal(scoreBehaviorState('sleep', makeInputs({ emotion: 'sleepy', emotionIntensity: 1 })).emotion, 25)
    assert.equal(scoreBehaviorState('sleep', makeInputs({ emotion: 'neutral', emotionIntensity: 1 })).emotion, 0)

    const night = scoreBehaviorState('sleep', makeInputs({ hourOfDay: 3 }))
    const afternoon = scoreBehaviorState('sleep', makeInputs({ hourOfDay: 15 }))
    assert.ok(night.time > afternoon.time)

    const returned = scoreBehaviorState('approach', makeInputs({ userReturned: true }))
    const stayed = scoreBehaviorState('approach', makeInputs({ userReturned: false }))
    assert.equal(returned.environment - stayed.environment, 35)

    const playful = scoreBehaviorState('play', makeInputs({
      personality: { playfulness: 1, affection: 0.5, independence: 0.5, nightOwl: 0.2 },
    }))
    const reserved = scoreBehaviorState('play', makeInputs({
      personality: { playfulness: 0, affection: 0.5, independence: 0.5, nightOwl: 0.2 },
    }))
    assert.equal(playful.personality - reserved.personality, 20)

    const penalized = scoreBehaviorState('idle', neutral, undefined, { cooldown: 6, repeat: 4 }, 1.5)
    assert.equal(penalized.penalty, 10)
    assert.equal(
      penalized.total,
      penalized.base +
        penalized.needs +
        penalized.emotion +
        penalized.time +
        penalized.environment +
        penalized.personality -
        penalized.penalty +
        penalized.noise,
    )
  })
})

// ---------------------------------------------------------------- 最短持续时间与例外

describe('BehaviorEngine 最短持续时间', () => {
  it('未到最短持续时间不得自主切换', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0, cooldowns: ZERO_COOLDOWN }))
    assert.equal(engine.force('idle', 1_000, 'user-poke'), true)
    const playful = makeInputs({
      simTimeMs: 1_100,
      needs: { energy: 70, curiosity: 30, boredom: 95, socialNeed: 20 },
      hourOfDay: 16,
    })
    const blocked = engine.update(playful)
    assert.equal(blocked.changed, false)
    assert.equal(blocked.reason, 'min-duration')
    assert.equal(blocked.state, 'idle')

    const allowed = engine.update({ ...playful, simTimeMs: 3_100 })
    assert.equal(allowed.changed, true)
    assert.equal(allowed.state, 'play')
    assert.equal(allowed.reason, 'need-play')
  })

  it('精力极低（必要需求）是明确例外：可绕过最短持续直接睡', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0, cooldowns: ZERO_COOLDOWN }))
    assert.equal(engine.force('idle', 1_000, 'user-poke'), true)
    const decision = engine.update(makeInputs({
      simTimeMs: 1_100,
      needs: { energy: 5, curiosity: 30, boredom: 30, socialNeed: 30 },
      hourOfDay: 14,
    }))
    assert.equal(decision.changed, true)
    assert.equal(decision.state, 'sleep')
    assert.equal(decision.reason, 'need-sleep')
  })
})

// ---------------------------------------------------------------- 切换余量

describe('BehaviorEngine switchMargin', () => {
  it('候选只比维持分高一点点时保持当前状态，余量归零才切换', () => {
    // 该输入下 wander 26 分、维持 idle 21 分：差 5 分，小于默认余量 6。
    const inputs = makeInputs({
      needs: { energy: 45, curiosity: 40, boredom: 10, socialNeed: 30 },
      hourOfDay: 12,
    })
    const conservative = new BehaviorEngine(makeConfig({
      noiseAmplitude: 0,
      switchMargin: 6,
      minDurationMs: ZERO_MIN_DURATION,
      cooldowns: ZERO_COOLDOWN,
    }))
    const eager = new BehaviorEngine(makeConfig({
      noiseAmplitude: 0,
      switchMargin: 0,
      minDurationMs: ZERO_MIN_DURATION,
      cooldowns: ZERO_COOLDOWN,
    }))

    const hold = conservative.update(inputs)
    assert.equal(hold.changed, false)
    assert.equal(hold.reason, 'switch-margin')
    assert.equal(hold.state, 'idle')

    const switched = eager.update(inputs)
    assert.equal(switched.changed, true)
    assert.equal(switched.state, 'wander')
    assert.equal(switched.reason, 'switch-wander')
  })
})

// ---------------------------------------------------------------- 冷却与重复惩罚

describe('BehaviorEngine 冷却与重复惩罚', () => {
  const playInputs = makeInputs({
    needs: { energy: 70, curiosity: 30, boredom: 90, socialNeed: 20 },
    hourOfDay: 16,
  })

  it('刚离开的状态在冷却期内分数显著下降且自动切换被拦截', () => {
    const noCooldown = new BehaviorEngine(makeConfig({
      noiseAmplitude: 0,
      minDurationMs: ZERO_MIN_DURATION,
      cooldowns: ZERO_COOLDOWN,
    }))
    const cooling = new BehaviorEngine(makeConfig({
      noiseAmplitude: 0,
      minDurationMs: ZERO_MIN_DURATION,
      cooldowns: { ...ZERO_COOLDOWN, play: 3_000 },
      cooldownPenalty: 30,
      switchMargin: 12,
    }))

    for (const engine of [noCooldown, cooling]) {
      assert.equal(engine.update(playInputs).state, 'play')
      assert.equal(engine.force('idle', 1_000, 'user-poke'), true)
    }

    const warm = noCooldown.update({ ...playInputs, simTimeMs: 2_000 })
    const cold = cooling.update({ ...playInputs, simTimeMs: 2_000 })
    // 冷却剩余 2000/3000 → 扣 20 分，且冷却期内绝不会切回 play（若无次优超阈值则保持 cooldown）。
    assert.equal(scoreOf(warm, 'play') - scoreOf(cold, 'play'), 20)
    assert.equal(warm.changed, true)
    assert.equal(warm.state, 'play')
    assert.notEqual(cold.state, 'play')
    if (!cold.changed) assert.equal(cold.reason, 'cooldown')
  })

  it('重复进入同一状态后该状态分数持续下降（有上限）', () => {
    const engine = new BehaviorEngine(makeConfig({
      noiseAmplitude: 0,
      minDurationMs: ZERO_MIN_DURATION,
      cooldowns: ZERO_COOLDOWN,
      cooldownPenalty: 0,
      switchMargin: 0,
      repeatPenalty: { perExtraRepeat: 8, max: 24, windowMs: 180_000 },
    }))

    const first = engine.update({ ...playInputs, simTimeMs: 0 })
    assert.equal(first.state, 'play')
    const firstScore = scoreOf(first, 'play')

    const expected = [
      { leaveAt: 1_000, at: 2_000, penalty: 0 },
      { leaveAt: 3_000, at: 4_000, penalty: 8 },
      { leaveAt: 5_000, at: 6_000, penalty: 16 },
      { leaveAt: 7_000, at: 8_000, penalty: 24 },
    ]
    for (const step of expected) {
      assert.equal(engine.force('idle', step.leaveAt, 'user-poke'), true)
      const decision = engine.update({ ...playInputs, simTimeMs: step.at })
      assert.equal(decision.state, 'play')
      assert.equal(scoreOf(decision, 'play'), firstScore - step.penalty)
    }
  })
})

// ---------------------------------------------------------------- 用户操作优先

describe('BehaviorEngine 用户操作优先', () => {
  it('interactionMode 非 none 时不自主切换，且返回固定内容', () => {
    const engine = new BehaviorEngine(makeConfig({ noiseAmplitude: 0 }))
    const modes: InteractionMode[] = ['dragged', 'talking', 'chat-input']
    for (const mode of modes) {
      const decision = engine.update(makeInputs({
        simTimeMs: 3_000,
        interactionMode: mode,
        // 即使精力已经低到触发必要需求，用户操作仍然优先。
        needs: { energy: 3, curiosity: 30, boredom: 30, socialNeed: 30 },
      }))
      assert.deepEqual(decision, {
        state: 'idle',
        changed: false,
        scores: [],
        action: 'idle',
        reason: 'user-interaction',
      })
      assert.equal(engine.state, 'idle')
    }

    // 用户操作结束后恢复自主决策（必要需求照常生效）。
    const resumed = engine.update(makeInputs({
      simTimeMs: 3_100,
      needs: { energy: 3, curiosity: 30, boredom: 30, socialNeed: 30 },
    }))
    assert.equal(resumed.changed, true)
    assert.equal(resumed.state, 'sleep')
    assert.equal(resumed.reason, 'need-sleep')
  })
})

// ---------------------------------------------------------------- 非法值处理

describe('BehaviorEngine 非法值处理', () => {
  it('isBehaviorState 只接受 7 个合法状态', () => {
    for (const state of BEHAVIOR_STATES) assert.equal(isBehaviorState(state), true)
    for (const invalid of ['talk', 'dragged', 'chat-input', 'sleepy', '', null, 7]) {
      assert.equal(isBehaviorState(invalid), false)
    }
  })

  it('force 拒绝非法状态字符串且状态不变', () => {
    const engine = new BehaviorEngine()
    for (const invalid of ['talk', 'dragged', 'chat-input']) {
      const forced = engine.force(invalid as unknown as BehaviorState, 100, 'user-poke')
      assert.equal(forced, false)
    }
    assert.equal(engine.state, 'idle')
    assert.equal(engine.force('idle', Number.NaN, 'user-poke'), false)
  })

  it('force 接受合法状态并把原因脱敏成固定短语', () => {
    const engine = new BehaviorEngine()
    assert.equal(engine.force('sleep', 100, 'user-poke'), true)
    assert.equal(engine.state, 'sleep')
    assert.equal(engine.forceReason, 'user-poke')
    assert.equal(engine.force('idle', 200, '用户输入了 secret 文本'), true)
    assert.equal(engine.forceReason, 'user-forced')
  })

  it('fromSnapshot 遇到非法状态直接抛错（持久化 fail-fast）', () => {
    const snapshot = new BehaviorEngine().toSnapshot()
    assert.throws(
      () => BehaviorEngine.fromSnapshot({ ...snapshot, state: 'talk' as unknown as BehaviorState }),
      /behavior-snapshot-invalid-state/,
    )
    assert.throws(
      () => BehaviorEngine.fromSnapshot({ ...snapshot, v: 2 as unknown as 1 }),
      /behavior-snapshot-invalid-state/,
    )
  })
})

// ---------------------------------------------------------------- 快照

describe('BehaviorEngine 快照', () => {
  it('toSnapshot/fromSnapshot 往返后状态、冷却与持续信息一致且能继续决策', () => {
    const config = makeConfig({ noiseAmplitude: 0 })
    const engine = new BehaviorEngine(config, seededRng(5))
    engine.update(makeInputs({
      simTimeMs: 3_000,
      needs: { energy: 70, curiosity: 90, boredom: 30, socialNeed: 20 },
      hourOfDay: 10,
    }))
    assert.equal(engine.force('idle', 5_000, 'user-poke'), true)
    engine.update(makeInputs({
      simTimeMs: 8_000,
      needs: { energy: 70, curiosity: 30, boredom: 90, socialNeed: 20 },
      hourOfDay: 16,
    }))

    const snapshot = engine.toSnapshot()
    const restored = BehaviorEngine.fromSnapshot(snapshot, config, seededRng(5))
    assert.deepEqual(restored.toSnapshot(), snapshot)

    const next = makeInputs({
      simTimeMs: 12_000,
      needs: { energy: 70, curiosity: 30, boredom: 95, socialNeed: 20 },
      hourOfDay: 18,
    })
    const fromOriginal = engine.update(next)
    const fromRestored = restored.update(next)
    assert.deepEqual(fromRestored, fromOriginal)
    assert.equal(restored.state, engine.state)
  })
})

// ---------------------------------------------------------------- 限流

describe('BehaviorEngine 限流', () => {
  it('maxSwitchesPerMinute 限流生效，窗口过期后恢复', () => {
    const engine = new BehaviorEngine(makeConfig({
      noiseAmplitude: 0,
      minDurationMs: ZERO_MIN_DURATION,
      cooldowns: ZERO_COOLDOWN,
      cooldownPenalty: 0,
      switchMargin: 0,
      maxSwitchesPerMinute: 2,
      repeatPenalty: { perExtraRepeat: 0, max: 0, windowMs: 180_000 },
    }))
    const play = (simTimeMs: number): BehaviorInputs => makeInputs({
      simTimeMs,
      needs: { energy: 70, curiosity: 30, boredom: 90, socialNeed: 20 },
      hourOfDay: 16,
    })
    const explore = (simTimeMs: number): BehaviorInputs => makeInputs({
      simTimeMs,
      needs: { energy: 70, curiosity: 90, boredom: 20, socialNeed: 20 },
      hourOfDay: 10,
    })

    assert.equal(engine.update(play(0)).state, 'play')
    assert.equal(engine.update(explore(1_000)).state, 'explore')

    const blocked = engine.update(play(2_000))
    assert.equal(blocked.changed, false)
    assert.equal(blocked.reason, 'switch-rate-limit')
    assert.equal(blocked.state, 'explore')

    const recovered = engine.update(play(61_001))
    assert.equal(recovered.changed, true)
    assert.equal(recovered.state, 'play')
    assert.equal(recovered.reason, 'need-play')
  })
})

// ---------------------------------------------------------------- 长跑

describe('BehaviorEngine 长跑稳定性', () => {
  it('1000 步不崩、状态合法、任一分钟窗口切换次数不超过上限', () => {
    const engine = new BehaviorEngine(undefined, seededRng(20_261_213))
    const stepMs = 500
    const switchTimes: number[] = []
    let previousChanged = false

    for (let step = 0; step < 1_000; step += 1) {
      const simTimeMs = step * stepMs
      const decision = engine.update(makeInputs({
        simTimeMs,
        needs: {
          energy: 50 + 45 * Math.sin(step / 23),
          curiosity: 50 + 45 * Math.sin(step / 31 + 1),
          boredom: 50 + 45 * Math.sin(step / 17 + 2),
          socialNeed: 50 + 45 * Math.sin(step / 41 + 3),
        },
        emotion: emotionAt(step),
        emotionIntensity: 0.8,
        hourOfDay: Math.floor(step / 60) % 24,
      }))

      assert.ok(BEHAVIOR_STATES.includes(decision.state), `第 ${step} 步出现非法状态`)
      assert.equal(decision.scores.length, 7)
      assert.equal(decision.action, behaviorAction(decision.state))
      assert.equal(decision.state, engine.state)

      if (decision.changed) {
        // 相邻两步都切换只能来自"必要需求"例外；否则说明最短持续失效。
        if (previousChanged) assert.equal(decision.reason, 'need-sleep')
        switchTimes.push(simTimeMs)
      }
      previousChanged = decision.changed
    }

    assert.ok(switchTimes.length > 0)
    assert.ok(switchTimes.length < 500, '切换过于频繁')
    for (const time of switchTimes) {
      const inWindow = switchTimes.filter((other) => other >= time - 59_999 && other <= time)
      assert.ok(
        inWindow.length <= DEFAULT_BEHAVIOR_ENGINE_CONFIG.maxSwitchesPerMinute,
        `${time}ms 附近的 60s 窗口内有 ${inWindow.length} 次切换`,
      )
    }
  })

  it('CALM_RUNTIME_BEHAVIOR_CONFIG 显著降低实机状态切换频率（≤2 次/分钟）', () => {
    const engine = new BehaviorEngine(CALM_RUNTIME_BEHAVIOR_CONFIG, seededRng(20_261_213))
    const switchTimes: number[] = []
    for (let step = 0; step < 600; step += 1) {
      const simTimeMs = step * 1_000
      const decision = engine.update(makeInputs({
        simTimeMs,
        needs: {
          energy: 65 + 25 * Math.sin(step / 50),
          curiosity: 55 + 35 * Math.sin(step / 40 + 1),
          boredom: 50 + 35 * Math.sin(step / 35 + 2),
          socialNeed: 45 + 35 * Math.sin(step / 45 + 3),
        },
        emotion: emotionAt(Math.floor(step / 20)),
        emotionIntensity: 0.7,
        hourOfDay: 15,
      }))
      if (decision.changed) switchTimes.push(simTimeMs)
    }
    assert.ok(switchTimes.length > 0)
    for (const time of switchTimes) {
      const inWindow = switchTimes.filter((other) => other >= time - 59_999 && other <= time)
      assert.ok(
        inWindow.length <= CALM_RUNTIME_BEHAVIOR_CONFIG.maxSwitchesPerMinute,
        `${time}ms 附近的 60s 窗口内有 ${inWindow.length} 次切换`,
      )
    }
  })
})
