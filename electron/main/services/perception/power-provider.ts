// 电源与电池低功耗感知提供者（IPerceptionProvider，遵循 SPEC 10.2）。
// 仅发布只读环境事实 power.battery，不直接执行行为决策。

import type { IPerceptionProvider } from '../../../../src/shared/contracts.js'
import type { WorldBlackboard } from './world-blackboard.js'

export type PowerFactValue = Readonly<{
  onBattery: boolean
}>

export type PowerProviderOptions = Readonly<{
  intervalMs?: number
  ttlMs?: number
  now?: () => number
  sampler: () => boolean
  onChange?: (onBattery: boolean) => void
}>

export class PowerPerceptionProvider implements IPerceptionProvider {
  private readonly board: WorldBlackboard
  private readonly intervalMs: number
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly sampler: () => boolean
  private readonly onChange?: (onBattery: boolean) => void
  private timer: NodeJS.Timeout | null = null
  private running = false
  private lastBattery: boolean | null = null

  constructor(board: WorldBlackboard, options: PowerProviderOptions) {
    this.board = board
    this.intervalMs = Math.max(5_000, options.intervalMs ?? 30_000)
    this.ttlMs = Math.max(this.intervalMs * 2, options.ttlMs ?? 90_000)
    this.now = options.now ?? Date.now
    this.sampler = options.sampler
    this.onChange = options.onChange
  }

  get isOnBattery(): boolean {
    return this.lastBattery === true
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.sampleOnce()
    this.timer = setInterval(() => this.sampleOnce(), this.intervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null }
  }

  sampleOnce(overrideBattery?: boolean): PowerFactValue {
    let onBattery = false
    try { onBattery = overrideBattery ?? this.sampler() } catch { onBattery = false }
    const changed = this.lastBattery !== onBattery
    this.lastBattery = onBattery
    const ts = this.now()
    const value: PowerFactValue = Object.freeze({ onBattery })
    this.board.publish({
      source: 'power-provider',
      key: 'power.battery',
      value,
      updatedAt: ts,
      expiresAt: ts + this.ttlMs,
      permission: 'allowed',
    })
    if (changed) this.onChange?.(onBattery)
    return value
  }
}
