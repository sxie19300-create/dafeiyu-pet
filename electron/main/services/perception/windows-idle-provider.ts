// WindowsIdleProvider：最小权限系统空闲感知提供者（SPEC 10.2 / 10.3）。
//
// 隐私红线：
//   - 只通过 Electron powerMonitor（或测试注入采样器）查询系统空闲秒数与 active/idle/locked/unknown 状态；
//   - 绝不录屏、不读键盘输入、不读剪贴板、不采集窗口标题或操作历史；
//   - 当用户从 idle / locked 回到 active 时标记一次 justReturned，供 InteractionEngine / BehaviorEngine 消费。

import type {
  IPerceptionProvider,
  IdleFactValue,
  UserActivityState,
} from '../../../../src/shared/contracts.js'
import type { WorldBlackboard } from './world-blackboard.js'

export type IdleSample = Readonly<{
  state: UserActivityState
  idleSeconds: number
}>

export type IdleSampler = () => IdleSample

export type WindowsIdleProviderOptions = Readonly<{
  sampler: IdleSampler
  intervalMs?: number
  ttlMs?: number
  /** 从 idle/locked 回归 active 后，justReturned 标志维持的窗口（ms）。 */
  returnWindowMs?: number
  /** 是否允许采集（用户可在设置关闭；关闭后发布 permission='denied'）。 */
  enabled?: boolean
  now?: () => number
}>

const VALID_STATES = new Set<UserActivityState>(['active', 'idle', 'locked', 'unknown'])

function sanitizeState(state: unknown): UserActivityState {
  return typeof state === 'string' && VALID_STATES.has(state as UserActivityState)
    ? (state as UserActivityState)
    : 'unknown'
}

export class WindowsIdleProvider implements IPerceptionProvider {
  private readonly board: WorldBlackboard
  private readonly sampler: IdleSampler
  private readonly intervalMs: number
  private readonly ttlMs: number
  private readonly returnWindowMs: number
  private readonly now: () => number
  private enabled: boolean
  private timer: NodeJS.Timeout | null = null
  private running = false
  private previousState: UserActivityState = 'unknown'
  private returnedUntilMs = 0

  constructor(board: WorldBlackboard, options: WindowsIdleProviderOptions) {
    this.board = board
    this.sampler = options.sampler
    this.intervalMs = Math.max(500, options.intervalMs ?? 5_000)
    this.ttlMs = Math.max(this.intervalMs * 3, options.ttlMs ?? 20_000)
    this.returnWindowMs = Math.max(5_000, options.returnWindowMs ?? 60_000)
    this.enabled = options.enabled ?? true
    this.now = options.now ?? Date.now
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    if (this.running) this.sampleOnce()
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

  sampleOnce(): IdleFactValue {
    const timestamp = this.now()
    if (!this.enabled) {
      const denied: IdleFactValue = Object.freeze({ state: 'unknown', idleSeconds: 0, justReturned: false })
      this.board.publish({
        source: 'windows-idle-provider',
        key: 'system.idle',
        value: denied,
        updatedAt: timestamp,
        expiresAt: timestamp + this.ttlMs,
        permission: 'denied',
      })
      return denied
    }
    let sampled: IdleSample
    try {
      sampled = this.sampler()
    } catch {
      sampled = { state: 'unknown', idleSeconds: 0 }
    }
    const state = sanitizeState(sampled.state)
    const idleSeconds = Number.isFinite(sampled.idleSeconds) && sampled.idleSeconds >= 0 ? sampled.idleSeconds : 0
    if ((this.previousState === 'idle' || this.previousState === 'locked') && state === 'active') {
      this.returnedUntilMs = timestamp + this.returnWindowMs
    }
    this.previousState = state
    const justReturned = state === 'active' && timestamp < this.returnedUntilMs
    const value: IdleFactValue = Object.freeze({ state, idleSeconds, justReturned })
    this.board.publish({
      source: 'windows-idle-provider',
      key: 'system.idle',
      value,
      updatedAt: timestamp,
      expiresAt: timestamp + this.ttlMs,
      permission: 'allowed',
    })
    return value
  }
}
