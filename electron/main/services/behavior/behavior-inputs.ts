// 把权威生命状态翻译成 BehaviorEngine 的决策输入。
//
// 这一层是纯函数，单独存在有两个理由：
//   1. BehaviorEngine 不认识 StateManager / 时钟 / 交互模式，只认识一张输入表，便于单测与回放；
//   2. 「谁有权决定 Activity」的边界在这里显形：本函数只做转换，不做任何决策。

import type { ActivityProfileMode, InteractionMode } from '../../../../src/shared/contracts.js'
import type { BehaviorInputs } from './behavior-engine.js'
import type { CoreState } from '../../state/state-manager.js'

export type BehaviorInputContext = Readonly<{
  /** 模拟时间（来自 SimulationClock，不是墙钟）。 */
  simTimeMs: number
  state: CoreState
  interactionMode: InteractionMode
  /** 本地小时（0–23），由 ClockProvider 提供；这里只接受已归一化的值。 */
  hourOfDay: number
  /** 用户是否刚回到桌前（主动社交触发源）。 */
  userReturned: boolean
  /** 情绪强度 0–1，由 EmotionEngine 维护；Phase 1 先用中性强度。 */
  emotionIntensity?: number
  /** 三档互动模式（SPEC 13.2，默认 normal）。 */
  activityMode?: ActivityProfileMode
}>

/** 输入是纯数据，输出也是纯数据；同样的输入必然得到同样的输入表。 */
export function deriveBehaviorInputs(context: BehaviorInputContext): BehaviorInputs {
  const { state } = context
  return {
    simTimeMs: context.simTimeMs,
    needs: {
      energy: state.needs.energy,
      curiosity: state.needs.curiosity,
      boredom: state.needs.boredom,
      socialNeed: state.needs.socialNeed,
    },
    emotion: state.emotion,
    emotionIntensity: clamp01(context.emotionIntensity ?? 0.5),
    bond: clampBond(state.bond),
    interactionMode: context.interactionMode,
    hourOfDay: normalizeHour(context.hourOfDay),
    userReturned: context.userReturned,
    ...(context.activityMode !== undefined ? { activityMode: context.activityMode } : {}),
    personality: {
      playfulness: state.personality.traits.playfulness,
      affection: state.personality.traits.affection,
      independence: state.personality.traits.independence,
      nightOwl: state.personality.traits.nightOwl,
    },
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function clampBond(value: number): number {
  if (!Number.isFinite(value)) return 50
  return value < 0 ? 0 : value > 100 ? 100 : value
}

function normalizeHour(hour: number): number {
  if (!Number.isFinite(hour)) return 0
  const wrapped = Math.floor(hour) % 24
  return wrapped < 0 ? wrapped + 24 : wrapped
}

/** 便于测试与离线结算：由毫秒时间戳求本地小时。 */
export function localHourOf(epochMs: number): number {
  return new Date(epochMs).getHours()
}
