// Main 侧光标轮询：把缓存的 Alpha Mask 变成真正的窗口穿透开关（Q1）。
//
// 为什么不靠 Renderer 上报：`setIgnoreMouseEvents(true)` 时 Renderer 收不到 mousemove，
// 只靠它上报命中会死锁（首击永远到不了）。因此穿透判定必须在 Main 完成——
// 矩形内约 60Hz，外部或隐藏时 10Hz；只有命中状态**变化**时才调用 setIgnoreMouseEvents。

import { screen } from 'electron'
import type { RectDip } from '../../../src/shared/contracts.js'
import { distanceToRect, HitTracker, type HitSample } from './hit-tracker.js'

export type CursorWatcherOptions = Readonly<{
  tracker: HitTracker
  /** 当前窗口 DIP 外接矩形（屏幕坐标）。 */
  windowDip(): RectDip | null
  /** 窗口是否允许接收输入（隐藏/暂停时应返回 false）。 */
  interactive(): boolean
  /** 命中状态变化时回调。 */
  onHitChange(hit: boolean, sample: HitSample): void
}>

export class CursorWatcher {
  private readonly options: CursorWatcherOptions
  private timer: NodeJS.Timeout | null = null
  private stopped = true
  private lastLoggedHit: boolean | null = null
  private lastCursor: { x: number; y: number } | null = null
  private lastCursorAtMs = 0

  constructor(options: CursorWatcherOptions) {
    this.options = options
  }

  /** 返回近期缓存光标（避免主循环、视线跟随与日志重复调用 screen.getCursorScreenPoint）。 */
  cachedCursor(maxAgeMs = 150): { x: number; y: number } | null {
    if (this.lastCursor === null) return null
    return Date.now() - this.lastCursorAtMs <= maxAgeMs ? this.lastCursor : null
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.schedule(this.options.tracker.pollIntervalMs(this.options.interactive()))
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.options.tracker.reset()
  }

  /** 立即采样一次（比如窗口刚被移动后，避免一帧内的穿透错判）。 */
  sampleOnce(force = false): HitSample | null {
    if (force) this.lastLoggedHit = null
    const sample = this.tick()
    if (sample?.insideBounds) this.schedule(this.options.tracker.pollIntervalMs(true))
    return sample
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.tick()
      this.schedule(this.options.tracker.pollIntervalMs(this.options.interactive()))
    }, delayMs)
    // 光标轮询不应阻止进程退出。
    this.timer.unref?.()
  }

  private tick(): HitSample | null {
    if (this.stopped) return null
    const windowDip = this.options.windowDip()
    if (windowDip === null || !this.options.interactive()) {
      this.options.tracker.reset()
      this.lastLoggedHit = null
      return null
    }
    const cursor = screen.getCursorScreenPoint()
    this.lastCursor = cursor
    this.lastCursorAtMs = Date.now()
    const local = { x: cursor.x - windowDip.x, y: cursor.y - windowDip.y }
    const base = this.options.tracker.sample(local, windowDip)
    const sample: HitSample = { ...base, distanceDip: distanceToRect(local, windowDip) }
    if (sample.changed || this.lastLoggedHit !== sample.hit) {
      this.lastLoggedHit = sample.hit
      this.options.onHitChange(sample.hit, sample)
    }
    return sample
  }
}
