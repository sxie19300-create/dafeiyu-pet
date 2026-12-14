// 本地桌面专注陪伴微工具：久坐/喝水提醒与番茄钟（纯本地计时，可确定性单测）。
// 严格遵守全屏保护、安静模式与防打扰时段，不产生任何外联。

export type CompanionTimerConfig = Readonly<{
  sedentaryEnabled: boolean
  /** 久坐/喝水提醒间隔（分钟，默认 45）。 */
  sedentaryIntervalMin: number
  /** 番茄专注默认时长（分钟，默认 25）。 */
  pomodoroMinutes: number
}>

export const DEFAULT_COMPANION_TIMER_CONFIG: CompanionTimerConfig = Object.freeze({
  sedentaryEnabled: false,
  sedentaryIntervalMin: 45,
  pomodoroMinutes: 25,
})

export type CompanionAlert = Readonly<{
  kind: 'sedentary' | 'pomodoro-done'
  text: string
}>

export class CompanionTimerService {
  private config: CompanionTimerConfig
  private lastSedentaryAtMs: number
  private pomodoroEndAtMs: number | null = null

  constructor(config: Partial<CompanionTimerConfig> = {}, nowMs = Date.now()) {
    this.config = Object.freeze({
      sedentaryEnabled: config.sedentaryEnabled ?? DEFAULT_COMPANION_TIMER_CONFIG.sedentaryEnabled,
      sedentaryIntervalMin: clampInt(config.sedentaryIntervalMin, 15, 180, 45),
      pomodoroMinutes: clampInt(config.pomodoroMinutes, 5, 90, 25),
    })
    this.lastSedentaryAtMs = nowMs
  }

  updateConfig(next: Partial<CompanionTimerConfig>, nowMs = Date.now()): void {
    const prevEnabled = this.config.sedentaryEnabled
    this.config = Object.freeze({
      sedentaryEnabled: next.sedentaryEnabled ?? this.config.sedentaryEnabled,
      sedentaryIntervalMin: clampInt(next.sedentaryIntervalMin, 15, 180, this.config.sedentaryIntervalMin),
      pomodoroMinutes: clampInt(next.pomodoroMinutes, 5, 90, this.config.pomodoroMinutes),
    })
    if (!prevEnabled && this.config.sedentaryEnabled) this.lastSedentaryAtMs = nowMs
  }

  startPomodoro(nowMs = Date.now(), minutes = this.config.pomodoroMinutes): void {
    const mins = clampInt(minutes, 1, 120, this.config.pomodoroMinutes)
    this.pomodoroEndAtMs = nowMs + mins * 60_000
  }

  cancelPomodoro(): void { this.pomodoroEndAtMs = null }
  get pomodoroActive(): boolean { return this.pomodoroEndAtMs !== null }
  pomodoroRemainingMs(nowMs = Date.now()): number {
    return this.pomodoroEndAtMs === null ? 0 : Math.max(0, this.pomodoroEndAtMs - nowMs)
  }

  tick(nowMs: number, allowsNotify: boolean): CompanionAlert | null {
    if (this.pomodoroEndAtMs !== null && nowMs >= this.pomodoroEndAtMs) {
      this.pomodoroEndAtMs = null
      if (allowsNotify) {
        return Object.freeze({ kind: 'pomodoro-done', text: '番茄专注时间到啦！快伸个懒腰喝口水歇五分钟吧～' })
      }
      return null
    }
    if (this.config.sedentaryEnabled && allowsNotify && !this.pomodoroActive) {
      const intervalMs = this.config.sedentaryIntervalMin * 60_000
      if (nowMs - this.lastSedentaryAtMs >= intervalMs) {
        this.lastSedentaryAtMs = nowMs
        return Object.freeze({ kind: 'sedentary', text: '坐了好久啦～起来活动一下肩膀、喝口温水顺便看看远处吧！' })
      }
    }
    return null
  }
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}
