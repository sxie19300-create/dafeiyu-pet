// WorldBlackboard：强类型环境感知事实黑板（SPEC 10.1 / 2.2-7）。
//
// 核心约束：
//   - 生产代码不得直接依赖未经校验的 unknown 数据；每类事实必须先通过强类型校验器才允许写入；
//   - permission === 'denied' 的事实可记录拒绝审计但对外 read() 一律返回 null（不泄漏值）；
//   - 过期事实（expiresAt <= now）自动视为无效，read() 返回 null；
//   - Provider 只发布事实，绝不通过本模块直接切换行为状态。

import type {
  ClockFactValue,
  IdleFactValue,
  TimeOfDayBucket,
  UserActivityState,
  WorldFact,
} from '../../../../src/shared/contracts.js'

export type PowerFactValue = Readonly<{
  onBattery: boolean
}>

export interface WorldFactSchemaMap {
  'clock.time': ClockFactValue
  'system.idle': IdleFactValue
  'power.battery': PowerFactValue
}

export type WorldFactKey = keyof WorldFactSchemaMap

type FactValidator<T> = (value: unknown) => value is T

const TIME_BUCKETS = new Set<TimeOfDayBucket>([
  'dawn',
  'morning',
  'noon',
  'afternoon',
  'evening',
  'late-night',
  'sleep-hours',
])

const USER_ACTIVITY_STATES = new Set<UserActivityState>(['active', 'idle', 'locked', 'unknown'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isClockFactValue(value: unknown): value is ClockFactValue {
  if (!isPlainRecord(value)) return false
  const { hour, minute, dayOfWeek, bucket } = value
  return (
    typeof hour === 'number' && Number.isInteger(hour) && hour >= 0 && hour <= 23 &&
    typeof minute === 'number' && Number.isInteger(minute) && minute >= 0 && minute <= 59 &&
    typeof dayOfWeek === 'number' && Number.isInteger(dayOfWeek) && dayOfWeek >= 0 && dayOfWeek <= 6 &&
    typeof bucket === 'string' && TIME_BUCKETS.has(bucket as TimeOfDayBucket)
  )
}

function isIdleFactValue(value: unknown): value is IdleFactValue {
  if (!isPlainRecord(value)) return false
  const { state, idleSeconds, justReturned } = value
  return (
    typeof state === 'string' && USER_ACTIVITY_STATES.has(state as UserActivityState) &&
    typeof idleSeconds === 'number' && Number.isFinite(idleSeconds) && idleSeconds >= 0 &&
    typeof justReturned === 'boolean'
  )
}

function isPowerFactValue(value: unknown): value is PowerFactValue {
  if (typeof value !== 'object' || value === null) return false
  return typeof (value as Record<string, unknown>)['onBattery'] === 'boolean'
}

const VALIDATORS: { readonly [K in WorldFactKey]: FactValidator<WorldFactSchemaMap[K]> } = {
  'clock.time': isClockFactValue,
  'system.idle': isIdleFactValue,
  'power.battery': isPowerFactValue,
}

export type WorldSnapshot = Readonly<{
  clock: WorldFact<ClockFactValue> | null
  idle: WorldFact<IdleFactValue> | null
  power?: WorldFact<PowerFactValue> | null
  capturedAt: number
}>

export class WorldBlackboard {
  private readonly facts = new Map<WorldFactKey, WorldFact<unknown>>()
  private readonly clock: () => number

  constructor(now: () => number = Date.now) {
    this.clock = now
  }

  /**
   * 写入一条经过强类型校验的环境事实。
   * 未注册 key、非法 source/时间戳/载荷值均返回 false 且不写入（fail-closed）。
   */
  publish<K extends WorldFactKey>(fact: WorldFact<WorldFactSchemaMap[K]> & { key: K }): boolean {
    if (typeof fact.source !== 'string' || fact.source.trim().length === 0) return false
    if (!(fact.key in VALIDATORS)) return false
    if (fact.permission !== 'allowed' && fact.permission !== 'denied') return false
    if (!Number.isFinite(fact.updatedAt) || fact.updatedAt < 0) return false
    if (fact.expiresAt !== undefined && (!Number.isFinite(fact.expiresAt) || fact.expiresAt < fact.updatedAt)) {
      return false
    }
    const validator = VALIDATORS[fact.key]
    if (!validator(fact.value)) return false

    const frozenValue = Object.freeze({ ...fact.value }) as WorldFactSchemaMap[K]
    const frozenFact: WorldFact<WorldFactSchemaMap[K]> = Object.freeze({
      source: fact.source.trim(),
      key: fact.key,
      value: frozenValue,
      updatedAt: fact.updatedAt,
      ...(fact.expiresAt !== undefined ? { expiresAt: fact.expiresAt } : {}),
      permission: fact.permission,
    })
    this.facts.set(fact.key, frozenFact)
    return true
  }

  /** 读取当前有效且 permission==='allowed' 的事实；过期或被拒绝均返回 null。 */
  read<K extends WorldFactKey>(key: K, now: number = this.clock()): WorldFact<WorldFactSchemaMap[K]> | null {
    const entry = this.facts.get(key)
    if (entry === undefined) return null
    if (entry.permission !== 'allowed') return null
    if (entry.expiresAt !== undefined && now >= entry.expiresAt) return null
    return entry as WorldFact<WorldFactSchemaMap[K]>
  }

  /** 清除所有已过期事实，返回清理数量。 */
  pruneExpired(now: number = this.clock()): number {
    let removed = 0
    for (const [key, fact] of this.facts.entries()) {
      if (fact.expiresAt !== undefined && now >= fact.expiresAt) {
        this.facts.delete(key)
        removed += 1
      }
    }
    return removed
  }

  /** 导出只读快照，供 BehaviorEngine / InteractionEngine 消费。 */
  snapshot(now: number = this.clock()): WorldSnapshot {
    return Object.freeze({
      clock: this.read('clock.time', now),
      idle: this.read('system.idle', now),
      power: this.read('power.battery', now),
      capturedAt: now,
    })
  }
}
