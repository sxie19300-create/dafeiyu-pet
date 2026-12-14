// 版本化持久化 Schema、校验与可重复可回滚迁移（SPEC 15 章 / ADR-002）。

import type {
  ActivityProfileMode,
  BehaviorState,
  EmotionType,
  PersonalityProfile,
  QuietHoursConfig,
} from '../../../../src/shared/contracts.js'
import type { BehaviorEngineSnapshot } from '../behavior/behavior-engine.js'
import type { EmotionEngineSnapshot } from '../emotion/emotion-engine.js'
import { isEmotionType } from '../emotion/emotion-engine.js'
import { isBehaviorState } from '../behavior/behavior-engine.js'
import { DEFAULT_OFFLINE_MAX_MS } from '../life/life-engine.js'
import type { RelationshipEngineSnapshot } from '../relationship/relationship-engine.js'
import {
  DEFAULT_CORE_STATE,
  DEFAULT_PERSONALITY,
  type CoreNeeds,
} from '../../state/state-manager.js'

export const CURRENT_STATE_SCHEMA_VERSION = 2
export const CURRENT_CONFIG_SCHEMA_VERSION = 1
export const MAX_RECENT_LIFE_EVENTS = 20

export type PersistedLifeEvent = Readonly<{
  atMs: number
  kind: string
  detail: string
}>

export type PersistedPosition = Readonly<{
  x: number
  y: number
  displayId: string
}>

export type PersistedStateV1 = Readonly<{
  schemaVersion: 1
  position: PersistedPosition
  needs: CoreNeeds
  behavior: BehaviorState
  emotion: EmotionType
  bond: number
  personality: PersonalityProfile
  recentLifeEvents: readonly PersistedLifeEvent[]
  lastSavedAt: number
  lastShutdownAt: number | null
  lastOfflineSettlementAt: number | null
  simulationTimeMs: number
  cumulativeSleepMs?: number
  cumulativeAwakeMs?: number
}>

export type PersistedStateV2 = Readonly<{
  schemaVersion: 2
  position: PersistedPosition
  needs: CoreNeeds
  behavior: BehaviorState
  emotion: EmotionType
  emotionIntensity: number
  bond: number
  personality: PersonalityProfile
  recentLifeEvents: readonly PersistedLifeEvent[]
  engineSnapshots: Readonly<{
    behavior?: BehaviorEngineSnapshot
    emotion?: EmotionEngineSnapshot
    relationship?: RelationshipEngineSnapshot
  }>
  lastSavedAt: number
  lastShutdownAt: number | null
  lastOfflineSettlementAt: number | null
  simulationTimeMs: number
  cumulativeSleepMs?: number
  cumulativeAwakeMs?: number
}>

export type PersistedConfigV1 = Readonly<{
  schemaVersion: 1
  activityMode: ActivityProfileMode
  quietHours: QuietHoursConfig
  hideOnFullscreen: boolean
  idlePerceptionEnabled: boolean
  /** 主动贴近抱鼠标表演开关（默认 true；旧配置缺失按 true 迁移）。 */
  proactivePerformanceEnabled?: boolean
  /** 空闲后躲到屏幕边缘的窥边开关（默认 true；旧配置缺失按 true 迁移）。 */
  idleHideEnabled?: boolean
  maxOfflineRecoveryMs: number
  circadianShiftHours: number
  autoLaunch: boolean
  /** 渲染模式：立体 WebGL（默认）或节能 2D（显著降低 GPU 内存占用）。 */
  renderMode?: 'webgl' | '2d-lite'
  /** 角色显示缩放倍率（0.75–1.5，默认 1）。 */
  characterScale?: number
  /** 轻量程序化音效开关（默认开启，自动遵守安静/全屏/防打扰）。 */
  soundEnabled?: boolean
  /** 笔记本电池供电时自动切换节能 2D 模式。 */
  batteryAutoSaver?: boolean
  /** 久坐/喝水轻提醒开关及间隔（分钟）。 */
  sedentaryReminder?: boolean
  sedentaryIntervalMin?: number
  ai: Readonly<{
    enabled: boolean
    endpoint: string
    model: string
    timeoutMs: number
  }>
  memory: Readonly<{
    enabled: boolean
    allowRemember: boolean
  }>
}>

export const DEFAULT_PERSISTED_CONFIG: PersistedConfigV1 = Object.freeze({
  schemaVersion: 1,
  activityMode: 'normal',
  quietHours: Object.freeze({ enabled: false, startHour: 23, endHour: 7 }),
  hideOnFullscreen: true,
  idlePerceptionEnabled: true,
  proactivePerformanceEnabled: true,
  idleHideEnabled: true,
  maxOfflineRecoveryMs: DEFAULT_OFFLINE_MAX_MS,
  circadianShiftHours: 0,
  autoLaunch: false,
  renderMode: 'webgl',
  characterScale: 1,
  soundEnabled: false,
  batteryAutoSaver: true,
  sedentaryReminder: false,
  sedentaryIntervalMin: 45,
  ai: Object.freeze({
    enabled: false,
    endpoint: 'http://127.0.0.1:18790/v1/chat/completions',
    model: 'dsh-default',
    timeoutMs: 12_000,
  }),
  memory: Object.freeze({
    enabled: false,
    allowRemember: false,
  }),
})

export function createDefaultPersistedState(nowMs: number): PersistedStateV2 {
  return Object.freeze({
    schemaVersion: 2,
    position: Object.freeze({ x: 0, y: 0, displayId: '' }),
    needs: DEFAULT_CORE_STATE.needs,
    behavior: DEFAULT_CORE_STATE.behavior,
    emotion: DEFAULT_CORE_STATE.emotion,
    emotionIntensity: 0,
    bond: DEFAULT_CORE_STATE.bond,
    personality: DEFAULT_PERSONALITY,
    recentLifeEvents: Object.freeze([]),
    engineSnapshots: Object.freeze({}),
    lastSavedAt: nowMs,
    lastShutdownAt: null,
    lastOfflineSettlementAt: null,
    simulationTimeMs: 0,
    cumulativeSleepMs: 0,
    cumulativeAwakeMs: 0,
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

/** 校验并向前迁移（v1 → v2）；非法或未知 schemaVersion 抛错（fail-fast）。 */
export function validateAndMigrateState(raw: unknown): PersistedStateV2 {
  if (!isRecord(raw)) throw new Error('state-schema-not-object')
  const version = raw['schemaVersion']
  if (version !== 1 && version !== 2) {
    throw new Error(`state-schema-unsupported-version:${String(version)}`)
  }
  const needs = raw['needs']
  if (
    !isRecord(needs) ||
    !isFiniteRange(needs['energy'], 0, 100) ||
    !isFiniteRange(needs['curiosity'], 0, 100) ||
    !isFiniteRange(needs['boredom'], 0, 100) ||
    !isFiniteRange(needs['socialNeed'], 0, 100)
  ) {
    throw new Error('state-schema-invalid-needs')
  }
  if (!isBehaviorState(raw['behavior'])) throw new Error('state-schema-invalid-behavior')
  if (!isEmotionType(raw['emotion'])) throw new Error('state-schema-invalid-emotion')
  if (!isFiniteRange(raw['bond'], 0, 100)) throw new Error('state-schema-invalid-bond')
  if (!isFiniteRange(raw['lastSavedAt'], 0, Number.MAX_SAFE_INTEGER)) {
    throw new Error('state-schema-invalid-lastSavedAt')
  }
  if (!isFiniteRange(raw['simulationTimeMs'], 0, Number.MAX_SAFE_INTEGER)) {
    throw new Error('state-schema-invalid-simulationTimeMs')
  }

  const pos = raw['position']
  const position: PersistedPosition =
    isRecord(pos) &&
    typeof pos['x'] === 'number' && Number.isFinite(pos['x']) &&
    typeof pos['y'] === 'number' && Number.isFinite(pos['y']) &&
    typeof pos['displayId'] === 'string'
      ? Object.freeze({ x: pos['x'], y: pos['y'], displayId: pos['displayId'] })
      : Object.freeze({ x: 0, y: 0, displayId: '' })

  const eventsRaw = raw['recentLifeEvents']
  const recentLifeEvents: PersistedLifeEvent[] = []
  if (Array.isArray(eventsRaw)) {
    for (const item of eventsRaw.slice(-MAX_RECENT_LIFE_EVENTS)) {
      if (
        isRecord(item) &&
        typeof item['atMs'] === 'number' && Number.isFinite(item['atMs']) &&
        typeof item['kind'] === 'string' && typeof item['detail'] === 'string'
      ) {
        recentLifeEvents.push(Object.freeze({
          atMs: item['atMs'],
          kind: item['kind'].slice(0, 48),
          detail: item['detail'].slice(0, 80),
        }))
      }
    }
  }

  const lastShutdownAt =
    raw['lastShutdownAt'] === null
      ? null
      : isFiniteRange(raw['lastShutdownAt'], 0, Number.MAX_SAFE_INTEGER)
        ? raw['lastShutdownAt']
        : null
  const lastOfflineSettlementAt =
    raw['lastOfflineSettlementAt'] === null
      ? null
      : isFiniteRange(raw['lastOfflineSettlementAt'], 0, Number.MAX_SAFE_INTEGER)
        ? raw['lastOfflineSettlementAt']
        : null

  const emotionIntensity =
    version === 2 && isFiniteRange(raw['emotionIntensity'], 0, 1) ? raw['emotionIntensity'] : 0
  const engineSnapshots =
    version === 2 && isRecord(raw['engineSnapshots'])
      ? (raw['engineSnapshots'] as PersistedStateV2['engineSnapshots'])
      : Object.freeze({})

  // V1 coreIdentity 永远保持固定默认，防止外部篡改磁盘注入非法身份。
  const personality: PersonalityProfile = DEFAULT_PERSONALITY
  return Object.freeze({
    schemaVersion: 2,
    position,
    needs: Object.freeze({
      energy: needs['energy'],
      curiosity: needs['curiosity'],
      boredom: needs['boredom'],
      socialNeed: needs['socialNeed'],
    }),
    behavior: raw['behavior'],
    emotion: raw['emotion'],
    emotionIntensity,
    bond: raw['bond'],
    personality,
    recentLifeEvents: Object.freeze(recentLifeEvents),
    engineSnapshots,
    lastSavedAt: raw['lastSavedAt'],
    lastShutdownAt,
    lastOfflineSettlementAt,
    simulationTimeMs: raw['simulationTimeMs'],
    cumulativeSleepMs:
      version === 2 && isFiniteRange(raw['cumulativeSleepMs'], 0, Number.MAX_SAFE_INTEGER)
        ? raw['cumulativeSleepMs']
        : 0,
    cumulativeAwakeMs:
      version === 2 && isFiniteRange(raw['cumulativeAwakeMs'], 0, Number.MAX_SAFE_INTEGER)
        ? raw['cumulativeAwakeMs']
        : 0,
  })
}

/** 可回滚迁移（v2 → v1）：用于升级回退场景，幂等无损保留核心生命字段。 */
export function rollbackStateToV1(state: PersistedStateV2): PersistedStateV1 {
  return Object.freeze({
    schemaVersion: 1,
    position: state.position,
    needs: state.needs,
    behavior: state.behavior,
    emotion: state.emotion,
    bond: state.bond,
    personality: state.personality,
    recentLifeEvents: state.recentLifeEvents,
    lastSavedAt: state.lastSavedAt,
    lastShutdownAt: state.lastShutdownAt,
    lastOfflineSettlementAt: state.lastOfflineSettlementAt,
    simulationTimeMs: state.simulationTimeMs,
  })
}

export function sanitizeEndpointUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim().slice(0, 256)
  if (trimmed.length === 0) return fallback
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return fallback
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback
  // 禁止在 URL 中内嵌 user:pass 凭据，防止明文落盘或泄漏到诊断包。
  if (parsed.username.length > 0 || parsed.password.length > 0) return fallback
  const host = parsed.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return fallback
  }
  return parsed.toString()
}

export function validateConfig(raw: unknown): PersistedConfigV1 {
  if (!isRecord(raw) || raw['schemaVersion'] !== 1) throw new Error('config-schema-invalid')
  const mode = raw['activityMode']
  const activityMode: ActivityProfileMode =
    mode === 'quiet' || mode === 'normal' || mode === 'lively' ? mode : 'normal'
  const qh = raw['quietHours']
  const quietHours: QuietHoursConfig =
    isRecord(qh) &&
    typeof qh['enabled'] === 'boolean' &&
    isFiniteRange(qh['startHour'], 0, 23) &&
    isFiniteRange(qh['endHour'], 0, 23)
      ? Object.freeze({ enabled: qh['enabled'], startHour: Math.floor(qh['startHour']), endHour: Math.floor(qh['endHour']) })
      : DEFAULT_PERSISTED_CONFIG.quietHours
  const aiRaw = isRecord(raw['ai']) ? raw['ai'] : {}
  const memRaw = isRecord(raw['memory']) ? raw['memory'] : {}
  return Object.freeze({
    schemaVersion: 1,
    activityMode,
    quietHours,
    hideOnFullscreen: true,
    idlePerceptionEnabled: typeof raw['idlePerceptionEnabled'] === 'boolean' ? raw['idlePerceptionEnabled'] : true,
    // 旧配置缺失这两个字段时按 true 迁移；只有显式 false 才关闭；非法类型回退 true。
    proactivePerformanceEnabled: typeof raw['proactivePerformanceEnabled'] === 'boolean' ? raw['proactivePerformanceEnabled'] : true,
    idleHideEnabled: typeof raw['idleHideEnabled'] === 'boolean' ? raw['idleHideEnabled'] : true,
    maxOfflineRecoveryMs: isFiniteRange(raw['maxOfflineRecoveryMs'], 60_000, 86_400_000)
      ? raw['maxOfflineRecoveryMs']
      : DEFAULT_PERSISTED_CONFIG.maxOfflineRecoveryMs,
    circadianShiftHours: isFiniteRange(raw['circadianShiftHours'], -6, 6) ? Math.round(raw['circadianShiftHours']) : 0,
    autoLaunch: typeof raw['autoLaunch'] === 'boolean' ? raw['autoLaunch'] : false,
    renderMode: raw['renderMode'] === '2d-lite' ? '2d-lite' : 'webgl',
    characterScale: isFiniteRange(raw['characterScale'], 0.75, 1.5)
      ? Math.round(raw['characterScale'] * 100) / 100
      : 1,
    soundEnabled: typeof raw['soundEnabled'] === 'boolean' ? raw['soundEnabled'] : false,
    batteryAutoSaver: typeof raw['batteryAutoSaver'] === 'boolean' ? raw['batteryAutoSaver'] : true,
    sedentaryReminder: typeof raw['sedentaryReminder'] === 'boolean' ? raw['sedentaryReminder'] : false,
    sedentaryIntervalMin: isFiniteRange(raw['sedentaryIntervalMin'], 15, 180)
      ? Math.round(raw['sedentaryIntervalMin'])
      : 45,
    ai: Object.freeze({
      enabled: typeof aiRaw['enabled'] === 'boolean' ? aiRaw['enabled'] : false,
      endpoint: sanitizeEndpointUrl(aiRaw['endpoint'], DEFAULT_PERSISTED_CONFIG.ai.endpoint),
      model: typeof aiRaw['model'] === 'string' && aiRaw['model'].trim().length > 0
        ? aiRaw['model'].trim().slice(0, 128)
        : DEFAULT_PERSISTED_CONFIG.ai.model,
      timeoutMs: isFiniteRange(aiRaw['timeoutMs'], 1_000, 60_000)
        ? aiRaw['timeoutMs']
        : DEFAULT_PERSISTED_CONFIG.ai.timeoutMs,
    }),
    memory: Object.freeze({
      enabled: typeof memRaw['enabled'] === 'boolean' ? memRaw['enabled'] : false,
      allowRemember: typeof memRaw['allowRemember'] === 'boolean' ? memRaw['allowRemember'] : false,
    }),
  })
}
