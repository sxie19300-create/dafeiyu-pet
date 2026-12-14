// 眨眼状态机（SPECIFICATION 4.3：眨眼；19 章性能要求：不新增定时器）。
//
// 为什么不用 setInterval/setTimeout：
// - 眨眼必须和渲染同帧（18–60 FPS 的任一架子上），独立定时器会让"眼睛闭一半"被画到
//   两帧之外，还会在渲染循环暂停（窗口隐藏/最小化）时继续空转；
// - 状态机由 update(nowMs) 推进，渲染循环暂停时它自然也暂停，恢复后不会补一串眨眼。
//
// 幂等性：同一个 nowMs 重复调用必须返回同样结果且不消耗随机数——渲染循环里
// 同一帧可能因为 resize/可见性回调被多调用一次，不能因此多眨一次眼。
//
// 强制定时器不存在；随机间隔来自注入的 rng，测试用固定 rng 即可完全复现。

import { envelope } from './easing.js'

export type BlinkState = Readonly<{ eyelid: number; nextBlinkAtMs: number; blinking: boolean }>

export type BlinkOptions = Readonly<{
  /** 两次自动眨眼之间的最短间隔（ms）。 */
  minIntervalMs?: number
  /** 两次自动眨眼之间的最长间隔（ms）。 */
  maxIntervalMs?: number
  /** 单次眨眼从睁到闭再睁开的时长（ms），一次完整 0→1→0。 */
  durationMs?: number
  /** 随机源；默认 Math.random。测试注入固定序列以获得确定性。 */
  rng?: () => number
}>

/** 与 puppet.ts 现有手感一致的默认值：每 2.2–5.2 秒眨一次，单次 140ms。 */
const DEFAULT_MIN_INTERVAL_MS = 2200
const DEFAULT_MAX_INTERVAL_MS = 5200
const DEFAULT_DURATION_MS = 140

/** 时长下限：durationMs=0 会让包络除零，1ms 仍是"一帧内闭合"的极限情况。 */
const MIN_DURATION_MS = 1

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

export class BlinkMachine {
  private readonly minIntervalMs: number
  private readonly maxIntervalMs: number
  private readonly durationMs: number
  private readonly rng: () => number

  /** 是否已经建立时间基准；首次 update 先建基准，不立刻眨眼。 */
  private started = false
  /** 已推进到的最大时刻（单调）。时钟回跳时不回退。 */
  private lastNowMs = 0
  /** 下一次自动眨眼应该开始的时刻；眨眼进行中已指向再下一次。 */
  private nextBlinkAtMs = 0
  /** 当前这次眨眼的起始时刻；null 表示此刻没在眨。 */
  private blinkStartMs: number | null = null
  /** 外部强制闭眼量 0..1（睡眠/半睡），与自动眨眼取 max。 */
  private forcedClosure = 0

  constructor(options: BlinkOptions = {}) {
    const min = Math.max(0, finiteOr(options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS, DEFAULT_MIN_INTERVAL_MS))
    const max = Math.max(min, finiteOr(options.maxIntervalMs ?? DEFAULT_MAX_INTERVAL_MS, DEFAULT_MAX_INTERVAL_MS))
    this.minIntervalMs = min
    this.maxIntervalMs = max
    this.durationMs = Math.max(
      MIN_DURATION_MS,
      finiteOr(options.durationMs ?? DEFAULT_DURATION_MS, DEFAULT_DURATION_MS),
    )
    const rng = options.rng
    this.rng = typeof rng === 'function' ? rng : Math.random
  }

  /**
   * 推进到 nowMs 并返回当前眼睑状态。
   *
   * - eyelid：0 = 全开，1 = 闭合；
   * - nextBlinkAtMs：下一次自动眨眼开始时刻（眨眼进行中指向再下一次）；
   * - blinking：本帧是否正处于闭合过程中。
   */
  update(nowMs: number): BlinkState {
    // 非有限时间戳：不推进、不消耗随机数，返回当前表现（渲染循环的防御性分支）。
    if (!Number.isFinite(nowMs)) return this.buildState()

    if (!this.started) {
      this.started = true
      this.lastNowMs = nowMs
      this.nextBlinkAtMs = nowMs + this.drawInterval()
      return this.buildState()
    }

    // 幂等：同一帧重复调用（或时钟回跳）不推进定时器、不重新抽随机数。
    if (nowMs <= this.lastNowMs) return this.buildState()
    this.lastNowMs = nowMs

    // 完成上一次眨眼：progress 到达 1 就结算，并把下一次排到"本次结束 + 随机间隔"。
    if (this.blinkStartMs !== null) {
      const progress = (nowMs - this.blinkStartMs) / this.durationMs
      if (progress >= 1) {
        this.blinkStartMs = null
        // 用 nowMs 而不是理论结束时刻，避免长挂起后连续补眨好几次。
        this.nextBlinkAtMs = nowMs + this.drawInterval()
      }
    }

    // 到点则开始一次新眨眼。
    if (this.blinkStartMs === null && nowMs >= this.nextBlinkAtMs) {
      this.blinkStartMs = nowMs
      // 下一次的排期在这里就定好：间隔 = 单次时长 + [min,max] 随机间隔。
      this.nextBlinkAtMs = nowMs + this.durationMs + this.drawInterval()
    }

    return this.buildState()
  }

  /**
   * 外部强制的闭眼量（0..1），用于睡眠、半睡等状态。
   *
   * 与自动眨眼取 max：睡眠时自动眨眼仍会"叠加"在强制闭眼之上（0.95 之上眨眼也看不出来），
   * 不会因为强制闭眼而改变眨眼节奏；下次 update 生效，本方法不改时间基准。
   */
  setForcedClosure(value: number): void {
    this.forcedClosure = clamp(finiteOr(value, 0), 0, 1)
  }

  /** 表现重建（generation 变化）时重新建立时间基准：不会立刻眨眼。 */
  reset(nowMs: number): void {
    this.started = false
    this.lastNowMs = Number.isFinite(nowMs) ? nowMs : 0
    this.nextBlinkAtMs = 0
    this.blinkStartMs = null
  }

  /** 当前眼睑值（不推进时间）；调试/overlay 用。 */
  get eyelid(): number {
    return this.buildState().eyelid
  }

  private buildState(): BlinkState {
    let auto = 0
    if (this.blinkStartMs !== null) {
      const progress = (this.lastNowMs - this.blinkStartMs) / this.durationMs
      // 包络保证 0→1→0；progress 越界时 envelope 已经夹过，这里仍夹一次防御。
      auto = progress <= 0 ? 0 : progress >= 1 ? 0 : envelope(progress)
    }
    const eyelid = auto > this.forcedClosure ? auto : this.forcedClosure
    return {
      eyelid: eyelid < 0 ? 0 : eyelid > 1 ? 1 : eyelid,
      nextBlinkAtMs: this.nextBlinkAtMs,
      blinking: this.blinkStartMs !== null,
    }
  }

  /** 抽一个 [minIntervalMs, maxIntervalMs] 的间隔；rng 返回越界值也夹住（防御坏随机源）。 */
  private drawInterval(): number {
    const sample = this.rng()
    const ratio = Number.isFinite(sample) ? clamp(sample, 0, 1) : 0
    return this.minIntervalMs + (this.maxIntervalMs - this.minIntervalMs) * ratio
  }
}
