// 一次性诊断：在给定需求下打印 BehaviorEngine 的候选评分与最终决策。
// 用法：node scripts/diagnose-behavior-scores.mjs [energy] [curiosity] [boredom] [socialNeed] [hour]
//
// 用途：调参或排查"为什么它总是选同一个活动"时，先看分项分数，而不是靠猜。

import { BehaviorEngine } from '../dist/app-tests/electron/main/services/behavior/behavior-engine.js'

const needs = {
  energy: Number(process.argv[2] ?? 62.8),
  curiosity: Number(process.argv[3] ?? 70.3),
  boredom: Number(process.argv[4] ?? 4.6),
  socialNeed: Number(process.argv[5] ?? 44.3),
}
const hourOfDay = Number(process.argv[6] ?? 3)

const engine = new BehaviorEngine(undefined, () => 0.5)
const decision = engine.update({
  simTimeMs: 1000,
  needs,
  emotion: 'neutral',
  emotionIntensity: 0.5,
  interactionMode: 'none',
  hourOfDay,
  userReturned: false,
  personality: { playfulness: 0.7, affection: 0.65, independence: 0.35, nightOwl: 0.3 },
})

process.stdout.write(`needs=${JSON.stringify(needs)} hour=${hourOfDay}\n`)
process.stdout.write(`decision=${decision.state} changed=${decision.changed} reason=${decision.reason}\n`)
for (const item of decision.scores) {
  process.stdout.write(`  ${item.state.padEnd(9)} ${item.score.toFixed(2)}\n`)
}
