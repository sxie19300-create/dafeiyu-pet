// ClockProvider：本地时间感知提供者（SPEC 10.2 / 8.4）。
// 只负责按间隔向 WorldBlackboard 发布强类型 clock.time 事实，不执行任何行为切换。

import type {
  ClockFactValue,
  IPerceptionProvider,
  TimeOfDayBucket,
} from '../../../../src/shared/contracts.js'
import type { WorldBlackboard } from './world-blackboard.js'

export function timeBucketForHour(hour: number): TimeOfDayBucket {
  const h = ((Math.floor(hour) % 24) + 24) % 24
  if (h >= 2 && h < 6) return 'sleep-hours'
  if (h >= 6 && h < 9) return 'dawn'
  if (h >= 9 && h < 12) return 'morning'
  if (h >= 12 && h < 14) return 'noon'
  if (h >= 14 && h < 18) return 'afternoon'
  if (h >= 18 && h < 22) return 'evening'
  return 'late-night'
}

export type ClockProviderOptions = Readonly<{
  intervalMs?: number
  ttlMs?: number
  now?: () => number
}>

export class ClockProvider implements IPerceptionProvider {
  private readonly board: WorldBlackboard
  private readonly intervalMs: number
  private readonly ttlMs: number
  private readonly now: () => number
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(board: WorldBlackboard, options: ClockProviderOptions = {}) {
    this.board = board
    this.intervalMs = Math.max(500, options.intervalMs ?? 15_000)
    this.ttlMs = Math.max(this.intervalMs * 2, options.ttlMs ?? 60_000)
    this.now = options.now ?? Date.now
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.sampleOnce()
    this.timer = setInterval(() => this.sampleOnce(), this.intervalMs)
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  sampleOnce(): ClockFactValue {
    const timestamp = this.now()
    const date = new Date(timestamp)
    const hour = date.getHours()
    const value: ClockFactValue = Object.freeze({
      hour,
      minute: date.getMinutes(),
      dayOfWeek: date.getDay(),
      bucket: timeBucketForHour(hour),
    })
    this.board.publish({
      source: 'clock-provider',
      key: 'clock.time',
      value,
      updatedAt: timestamp,
      expiresAt: timestamp + this.ttlMs,
      permission: 'allowed',
    })
    return value
  }
}
