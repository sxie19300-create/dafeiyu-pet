// Phase 4 完整闭环确定性事件流重放测试（v1_1.md Phase 4 全部放行门禁）：
//   1. 需求 / 情绪 / 人格 / 关系 / Activity 职责分离、单向数据流（DAG）；
//   2. 同一事件流 + 同一种子两次重放逐字段完全一致；
//   3. 核心人格与 V1 特质全程不被自动篡改；
//   4. 无循环自激（情绪可自然回落、无高频闪烁），且活动多样性较 Phase 3 显著提升。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BehaviorEngine } from '../../../electron/main/services/behavior/behavior-engine.js'
import { deriveBehaviorInputs } from '../../../electron/main/services/behavior/behavior-inputs.js'
import {
  EmotionEngine,
  type EmotionEventKind,
} from '../../../electron/main/services/emotion/emotion-engine.js'
import { LifeEngine } from '../../../electron/main/services/life/life-engine.js'
import { createRng } from '../../../electron/main/services/life/rng.js'
import { PersonalityService } from '../../../electron/main/services/personality/personality-service.js'
import {
  RelationshipEngine,
  type RelationshipEventKind,
} from '../../../electron/main/services/relationship/relationship-engine.js'
import {
  DEFAULT_CORE_STATE,
  DEFAULT_PERSONALITY,
  StateManager,
} from '../../../electron/main/state/state-manager.js'

const TICK_MS = 1000
const VIRTUAL_HOURS = 6
const STEPS = Math.round((VIRTUAL_HOURS * 3_600_000) / TICK_MS)

type ScriptedEvent = Readonly<{
  step: number
  relKind: RelationshipEventKind
  emotionKind: EmotionEventKind
}>

const EVENT_STREAM: readonly ScriptedEvent[] = [
  { step: 600, relKind: 'poke-head', emotionKind: 'poke-head' },
  { step: 1_800, relKind: 'chat-message', emotionKind: 'chat-message' },
  { step: 4_200, relKind: 'poke-fin', emotionKind: 'poke-fin' },
  { step: 7_200, relKind: 'rough-drag', emotionKind: 'rough-drag' },
  { step: 10_800, relKind: 'user-return', emotionKind: 'user-return' },
  { step: 14_400, relKind: 'poke-face', emotionKind: 'poke-face' },
  { step: 18_000, relKind: 'chat-message', emotionKind: 'chat-message' },
]

type Phase4ReplayReport = Readonly<{
  steps: number
  behaviorSwitches: number
  emotionSwitches: number
  distinctBehaviors: readonly string[]
  distinctEmotions: readonly string[]
  durationsMinutes: Readonly<Record<string, number>>
  finalBond: number
  finalBondTier: string
  finalEmotion: string
  finalNeeds: Readonly<Record<string, number>>
  personalityIntact: boolean
  behaviorSequence: readonly string[]
  emotionSequence: readonly string[]
  version: number
}>

function runReplay(seed: number, events: readonly ScriptedEvent[]): Phase4ReplayReport {
  const life = new LifeEngine(undefined, createRng(seed))
  const relationship = new RelationshipEngine({ initialBond: DEFAULT_CORE_STATE.bond })
  const emotion = new EmotionEngine()
  const personality = new PersonalityService(DEFAULT_PERSONALITY)
  const behavior = new BehaviorEngine(undefined, createRng(seed + 1))
  const stateManager = new StateManager(DEFAULT_CORE_STATE, { now: () => 0 })

  const eventsByStep = new Map<number, ScriptedEvent[]>()
  for (const ev of events) {
    const bucket = eventsByStep.get(ev.step) ?? []
    bucket.push(ev)
    eventsByStep.set(ev.step, bucket)
  }

  let simTimeMs = 0
  let behaviorSwitches = 0
  let emotionSwitches = 0
  const durations: Record<string, number> = {}
  const behaviorSequence: string[] = []
  const emotionSequence: string[] = []
  const seenEmotions = new Set<string>([stateManager.state.emotion])

  for (let step = 0; step < STEPS; step += 1) {
    simTimeMs += TICK_MS
    const hourOfDay = (9 + simTimeMs / 3_600_000) % 24
    const core = stateManager.state
    const traits = core.personality.traits

    let userReturned = false
    const scheduled = eventsByStep.get(step)
    if (scheduled !== undefined) {
      for (const ev of scheduled) {
        const relEv = relationship.applyEvent({ kind: ev.relKind, simTimeMs, traits })
        const emoEv = emotion.applyEvent({ kind: ev.emotionKind, simTimeMs, bond: relEv.bond, traits })
        personality.recordSignal({ kind: 'positive-interaction', weight: 0.4, simTimeMs })
        if (emoEv.changed) {
          emotionSwitches += 1
          emotionSequence.push(emoEv.emotion)
          seenEmotions.add(emoEv.emotion)
        }
        if (ev.relKind === 'user-return') userReturned = true
      }
      personality.evaluateEvolution()
    }

    const lifeSnap = life.step({ needs: core.needs, behavior: core.behavior, simTimeMs, deltaMs: TICK_MS, hourOfDay })
    const relSnap = relationship.step({ simTimeMs, deltaMs: TICK_MS, traits })
    const emoSnap = emotion.step({ needs: lifeSnap.needs, bond: relSnap.bond, traits, simTimeMs, deltaMs: TICK_MS })
    if (emoSnap.changed) {
      emotionSwitches += 1
      emotionSequence.push(emoSnap.emotion)
      seenEmotions.add(emoSnap.emotion)
    }

    const decision = behavior.update(
      deriveBehaviorInputs({
        simTimeMs,
        state: { ...core, needs: lifeSnap.needs, emotion: emoSnap.emotion, bond: relSnap.bond },
        emotionIntensity: emoSnap.intensity,
        interactionMode: 'none',
        hourOfDay,
        userReturned,
      }),
    )
    stateManager.apply(
      {
        needs: lifeSnap.needs,
        emotion: emoSnap.emotion,
        bond: relSnap.bond,
        simulationTimeMs: simTimeMs,
        ...(decision.changed ? { behavior: decision.state } : {}),
      },
      decision.changed ? decision.reason : 'life-tick',
    )
    if (decision.changed) {
      behaviorSwitches += 1
      behaviorSequence.push(decision.state)
    }
    durations[stateManager.state.behavior] = (durations[stateManager.state.behavior] ?? 0) + TICK_MS
  }

  return {
    steps: STEPS,
    behaviorSwitches,
    emotionSwitches,
    distinctBehaviors: [...new Set(behaviorSequence)].sort(),
    distinctEmotions: [...seenEmotions].sort(),
    durationsMinutes: Object.fromEntries(
      Object.entries(durations).map(([key, ms]) => [key, Math.round((ms / 60_000) * 10) / 10]),
    ),
    finalBond: stateManager.state.bond,
    finalBondTier: relationship.tier,
    finalEmotion: stateManager.state.emotion,
    finalNeeds: Object.fromEntries(
      Object.entries(stateManager.state.needs).map(([k, v]) => [k, Math.round(v * 10) / 10]),
    ),
    personalityIntact:
      JSON.stringify(stateManager.state.personality) === JSON.stringify(DEFAULT_PERSONALITY) &&
      JSON.stringify(personality.profile) === JSON.stringify(DEFAULT_PERSONALITY),
    behaviorSequence,
    emotionSequence,
    version: stateManager.version,
  }
}

describe('Phase 4 完整闭环事件流重放', () => {
  it('同一事件流 + 同一种子两次重放逐字段完全一致', () => {
    const first = runReplay(20261213, EVENT_STREAM)
    const second = runReplay(20261213, EVENT_STREAM)
    assert.deepEqual(second, first)
  })

  it('无循环自激、核心人格零篡改、情绪与行为多态自然轮换', () => {
    const report = runReplay(20261213, EVENT_STREAM)
    assert.equal(report.personalityIntact, true, '核心人格或 V1 特质发生了未授权变化')
    assert.ok(report.finalBond > 50, `正向事件流后亲密度应上升，实际 ${report.finalBond}`)
    assert.ok(report.distinctEmotions.length >= 4, `情绪多样性不足：${report.distinctEmotions.join('/')}`)
    assert.ok(report.emotionSwitches <= 120, `情绪切换过于频繁（${report.emotionSwitches} 次），疑似循环自激`)
    assert.ok(report.distinctBehaviors.length >= 4, `行为多样性不足：${report.distinctBehaviors.join('/')}`)
    // 单一活动不再像 Phase 3 那样垄断 73% 以上时长。
    const totalMinutes = VIRTUAL_HOURS * 60
    for (const [state, minutes] of Object.entries(report.durationsMinutes)) {
      const share = minutes / totalMinutes
      assert.ok(share < 0.6, `活动 ${state} 占比 ${(share * 100).toFixed(1)}% 过高，存在单一化`)
    }
    const summary = {
      steps: report.steps,
      behaviorSwitches: report.behaviorSwitches,
      emotionSwitches: report.emotionSwitches,
      distinctBehaviors: report.distinctBehaviors,
      distinctEmotions: report.distinctEmotions,
      durationsMinutes: report.durationsMinutes,
      finalBond: report.finalBond,
      finalBondTier: report.finalBondTier,
      finalNeeds: report.finalNeeds,
      personalityIntact: report.personalityIntact,
    }
    process.stdout.write(`PHASE4-REPLAY ${JSON.stringify(summary)}\n`)
  })
})
