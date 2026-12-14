// 光标静止追踪器：把电光石火的原始光标采样折叠成"连续静止时段"。
//
// 设计要点：
// - 纯类，不读墙钟、不依赖 Electron：时间全部由调用方注入（nowMs），采样可重放。
// - 只有距当前锚点的欧氏距离严格大于阈值才视为移动并开启新的 restEpoch；阈值内的微抖
//   不更新锚点、不重置计时。这样"抱鼠标"不会因为手抖 1-2 DIP 就前功尽弃。
// - restEpoch 单调递增且 reset 也不回退，保证"一次连续静止时段只触发一次抱鼠标"在重置后
//   仍能通过 epoch 比较来去重（不会复用旧编号）。

export type CursorPoint = Readonly<{ x: number; y: number }>

export type CursorStillSample = Readonly<{
  point: CursorPoint
  moved: boolean
  stillMs: number
  restEpoch: number
  /**
   * 附加只读位：采样发生时追踪器是否仍处于追踪状态。CursorStillTracker 的每个样本都填 true；
   * 未追踪（未开始 / reset 之后）时不会有有效样本，Main 应把 null 传给导演。
   * 声明为可选是为了让手工构造样本的调用方/测试仍然类型兼容；导演只在显式 false 时拒绝。
   */
  isTracking?: boolean
}>

const DEFAULT_MOVE_THRESHOLD_DIP = 3
const ZERO_POINT: CursorPoint = Object.freeze({ x: 0, y: 0 })

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isFinitePoint(value: unknown): value is CursorPoint {
  if (typeof value !== 'object' || value === null) return false
  const point = value as { x?: unknown; y?: unknown }
  return isFiniteNumber(point.x) && isFiniteNumber(point.y)
}

function freezePoint(x: number, y: number): CursorPoint {
  return Object.freeze({ x, y })
}

export class CursorStillTracker {
  private readonly moveThresholdDip: number
  /** 当前（或最后一次）静止时段的编号；从 0 起，每开一个新时段 +1。reset 不回退。 */
  private restEpoch = 0
  private tracking = false
  /** 连续静止时段的锚点：阈值内的漂移不会改写它。 */
  private anchor: CursorPoint | null = null
  /** 当前静止时段开始时刻（锚点时刻）；静止期间不回退、不更新。 */
  private restStartedAtMs = 0
  /** 最近一次有效样本的静止时长；单调不减，时间回退时保持不变。 */
  private stillMs = 0

  constructor(moveThresholdDip: number = DEFAULT_MOVE_THRESHOLD_DIP) {
    // 阈值必须是有限正数；0、负数、NaN、±Infinity 一律回退到默认 3 DIP。
    this.moveThresholdDip = isFiniteNumber(moveThresholdDip) && moveThresholdDip > 0
      ? moveThresholdDip
      : DEFAULT_MOVE_THRESHOLD_DIP
  }

  /** 当前静止时段编号（最后一次有效样本的值）。 */
  get epoch(): number {
    return this.restEpoch
  }

  get isTracking(): boolean {
    return this.tracking
  }

  /**
   * 丢弃当前静止时段：清空锚点/计时并停止追踪。epoch 计数器刻意保留，
   * 使 reset 之后的下一次有效 sample 一定得到从未使用过的、更大的 epoch。
   */
  reset(): void {
    this.tracking = false
    this.anchor = null
    this.restStartedAtMs = 0
    this.stillMs = 0
  }

  /**
   * 注入一次光标采样。
   *
   * 坏输入（非有限坐标或非有限时间）：不改变任何内部状态，返回最近一次有效结果
   * （尚未有有效样本时为 {0,0}/0/当前 epoch，isTracking=false），不会消耗新 epoch。
   *
   * 时间回退（nowMs 早于锚点时刻）：按 elapsed=0 处理，且**保持原锚点时刻**（不把锚点
   * 时刻改写到更早的 nowMs）。因此 stillMs 在回退样本上保持不变、不会倒退，等时间重新
   * 走到锚点时刻之后按 nowMs - 锚点时刻继续增长；回退本身不会被误判为移动。
   */
  sample(point: CursorPoint, nowMs: number): CursorStillSample {
    if (!isFinitePoint(point) || !isFiniteNumber(nowMs)) {
      return this.invalidSample()
    }

    if (!this.tracking || this.anchor === null) {
      // 首次有效样本或 reset 之后：开启新的连续静止时段。
      this.restEpoch += 1
      this.tracking = true
      this.anchor = freezePoint(point.x, point.y)
      this.restStartedAtMs = nowMs
      this.stillMs = 0
      return this.sampleOf(this.anchor, false, 0)
    }

    const distance = Math.hypot(point.x - this.anchor.x, point.y - this.anchor.y)
    if (distance > this.moveThresholdDip) {
      // 超过阈值：判定为真实移动，锚点与开始时刻换成新位置，开启新 epoch。
      this.restEpoch += 1
      this.anchor = freezePoint(point.x, point.y)
      this.restStartedAtMs = nowMs
      this.stillMs = 0
      return this.sampleOf(this.anchor, true, 0)
    }

    // 阈值内（含恰好等于阈值）：保持原锚点与原锚点时刻，仅按注入时间推进 stillMs。
    const elapsed = nowMs > this.restStartedAtMs ? nowMs - this.restStartedAtMs : 0
    this.stillMs = Math.max(this.stillMs, elapsed)
    return this.sampleOf(this.anchor, false, this.stillMs)
  }

  private sampleOf(point: CursorPoint, moved: boolean, stillMs: number): CursorStillSample {
    return Object.freeze({
      point,
      moved,
      stillMs,
      restEpoch: this.restEpoch,
      isTracking: this.tracking,
    })
  }

  private invalidSample(): CursorStillSample {
    return Object.freeze({
      point: this.anchor ?? ZERO_POINT,
      moved: false,
      stillMs: this.stillMs,
      restEpoch: this.restEpoch,
      isTracking: this.tracking,
    })
  }
}
