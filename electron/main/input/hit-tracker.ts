// 光标穿透判定（纯逻辑，可确定性单测）。
//
// 背景：`setIgnoreMouseEvents(true)` 生效时 Renderer 收不到 mousemove，只靠 Renderer 上报
// 命中会形成死锁（永远等不到首击）。Q1 的修订方案是 Main 侧分级轮询 + 缓存的 64×64
// Alpha Mask 自行判定，本模块实现其中的坐标换算、阈值迟滞与轮询分级，不接触 Electron。

import type { AlphaMaskAtlasUpload, AlphaMaskPoseUpdate, AlphaMaskUpload, RectDip } from '../../../src/shared/contracts.js'
import { HIT_THRESHOLDS } from '../../../src/shared/contracts.js'

export type HitTrackerConfig = Readonly<{
  enterAlpha: number
  exitAlpha: number
  exitDilationCells: number
  idlePollMs: number
  activePollMs: number
}>

export const DEFAULT_HIT_CONFIG: HitTrackerConfig = {
  enterAlpha: HIT_THRESHOLDS.enterAlpha,
  exitAlpha: HIT_THRESHOLDS.exitAlpha,
  exitDilationCells: HIT_THRESHOLDS.exitDilationCells,
  idlePollMs: HIT_THRESHOLDS.idlePollMs,
  activePollMs: HIT_THRESHOLDS.activePollMs,
}

export type HitSample = Readonly<{
  /** 是否命中实体区（决定 setIgnoreMouseEvents 是否关闭穿透）。 */
  hit: boolean
  /** 是否已进入窗口外接矩形（决定轮询频率）。 */
  insideBounds: boolean
  /** 该点的覆盖率（0–255），未命中区域为 0。 */
  coverage: number
  /** 是否发生了穿透状态变化。 */
  changed: boolean
  /** 光标到窗口矩形的距离（DIP，矩形内为 0）。 */
  distanceDip?: number
}>

/** 缓存一份 Mask 并跟踪迟滞状态；每代次/布局变化时用 `updateMask` 替换。 */
export class HitTracker {
  private readonly config: HitTrackerConfig
  private mask: AlphaMaskUpload | null = null
  private atlas: { generation: number; size: number; frames: number; data: Uint8Array } | null = null
  private poseIndex = 0
  private flipped = false
  private hit = false
  private inside = false
  private lastDistance: number | null = null
  private approachSamples = 0
  private readonly burstMs = 8

  constructor(config: HitTrackerConfig = DEFAULT_HIT_CONFIG) {
    this.config = config
  }

  updateMask(mask: AlphaMaskUpload): void {
    if (mask.size !== 64) throw Error('mask-size')
    if (mask.data.length !== mask.size * mask.size) throw Error('mask-length')
    if (mask.rectDip.width <= 0 || mask.rectDip.height <= 0) throw Error('mask-rect')
    this.atlas = null
    this.flipped = false
    this.mask = mask
    // 换 Mask 等同换代次：先复位，下一次采样重新判定，避免用旧状态卡住穿透。
    this.hit = false
  }

  /** 预载全姿势 64×64 Mask 字典（每代次 1 次），之后仅需极轻量 updateMaskPose。 */
  loadMaskAtlas(upload: AlphaMaskAtlasUpload): void {
    if (upload.size !== 64) throw Error('mask-size')
    if (upload.frames < 1 || upload.data.length !== upload.frames * upload.size * upload.size) {
      throw Error('mask-length')
    }
    if (upload.poseIndex < 0 || upload.poseIndex >= upload.frames) throw Error('mask-pose')
    if (upload.rectDip.width <= 0 || upload.rectDip.height <= 0) throw Error('mask-rect')
    const isNewGeneration = this.atlas === null || this.atlas.generation !== upload.generation
    this.atlas = {
      generation: upload.generation,
      size: upload.size,
      frames: upload.frames,
      data: upload.data,
    }
    this.poseIndex = upload.poseIndex
    this.flipped = upload.flipped
    this.mask = {
      generation: upload.generation,
      size: upload.size,
      data: this.slicePose(upload.poseIndex),
      rectDip: upload.rectDip,
    }
    if (isNewGeneration) this.hit = false
  }

  /** 热路径轻量切换姿势/朝向/矩形：零二进制复制、不重置迟滞状态以防边缘闪烁。 */
  updateMaskPose(update: AlphaMaskPoseUpdate): boolean {
    if (this.atlas === null || this.atlas.generation !== update.generation) return false
    if (update.poseIndex < 0 || update.poseIndex >= this.atlas.frames) return false
    if (update.rectDip.width <= 0 || update.rectDip.height <= 0) return false
    this.poseIndex = update.poseIndex
    this.flipped = update.flipped
    this.mask = {
      generation: update.generation,
      size: this.atlas.size,
      data: this.slicePose(update.poseIndex),
      rectDip: update.rectDip,
    }
    return true
  }

  private slicePose(index: number): Uint8Array {
    const atlas = this.atlas!
    const stride = atlas.size * atlas.size
    return atlas.data.subarray(index * stride, (index + 1) * stride)
  }

  get hasMask(): boolean {
    return this.mask !== null
  }

  get hitState(): boolean {
    return this.hit
  }

  get currentPoseIndex(): number {
    return this.poseIndex
  }

  /** 当前 Mask 覆盖的窗口局部 DIP 矩形（验收与诊断用）。 */
  maskRect(): RectDip | null {
    return this.mask === null ? null : this.mask.rectDip
  }

  /**
   * @param cursorDip 光标在**窗口局部** DIP 坐标
   * @param windowDip 当前窗口 DIP 外接矩形（屏幕坐标）
   */
  sample(cursorDip: Readonly<{ x: number; y: number }>, windowDip: RectDip): HitSample {
    const insideBounds = cursorDip.x >= 0 && cursorDip.y >= 0 &&
      cursorDip.x < windowDip.width && cursorDip.y < windowDip.height
    // 常态矩形外 10Hz。快速接近时，在下一次慢轮询前短暂加采，避免首击盲窗。
    const distance = distanceToRect(cursorDip, windowDip)
    if (this.lastDistance === null || distance > this.lastDistance) {
      this.approachSamples = 0
    } else if (this.approachSamples > 0) {
      this.approachSamples -= 1
    } else if (this.lastDistance - distance >= 32 && distance <= 360) {
      this.approachSamples = Math.ceil(this.config.idlePollMs / this.burstMs) + 3
    }
    this.lastDistance = distance
    this.inside = insideBounds
    if (!insideBounds) {
      const changed = this.hit
      this.hit = false
      return { hit: false, insideBounds: false, coverage: 0, changed }
    }
    const mask = this.mask
    if (mask === null) {
      // 还没有 Mask：保守按"非命中"处理，保持点击穿透，绝不拦截用户点击。
      const changed = this.hit
      this.hit = false
      return { hit: false, insideBounds: true, coverage: 0, changed }
    }
    const coverage = sampleMask(mask, cursorDip, this.flipped)
    const wasHit = this.hit
    if (wasHit) {
      this.hit = coverage >= this.config.exitAlpha || this.hasNeighbourSolid(mask, cursorDip)
    } else {
      this.hit = coverage >= this.config.enterAlpha
    }
    return { hit: this.hit, insideBounds: true, coverage, changed: this.hit !== wasHit }
  }

  reset(): void {
    this.lastDistance = null
    this.approachSamples = 0
    this.inside = false
    this.hit = false
  }

  /**
   * 轮询间隔。
   *
   * @param interactive 桌宠当前是否可见且允许交互（隐藏/暂停时为 false）
   */
  pollIntervalMs(interactive: boolean): number {
    if (!interactive) return this.config.idlePollMs
    if (this.approachSamples > 0) return this.burstMs
    return this.inside ? this.config.activePollMs : this.config.idlePollMs
  }

  /** 迟滞带内、或邻近 exitDilationCells 格内仍有实体，则维持命中，避免边缘反复闪烁。 */
  private hasNeighbourSolid(mask: AlphaMaskUpload, cursorDip: Readonly<{ x: number; y: number }>): boolean {
    const cell = this.cellOf(mask, cursorDip)
    if (cell === null) return false
    const range = this.config.exitDilationCells
    for (let dy = -range; dy <= range; dy += 1) {
      for (let dx = -range; dx <= range; dx += 1) {
        const value = cellAt(mask, cell.x + dx, cell.y + dy, this.flipped)
        if (value >= this.config.enterAlpha) return true
      }
    }
    return false
  }

  private cellOf(mask: AlphaMaskUpload, cursorDip: Readonly<{ x: number; y: number }>): { x: number; y: number } | null {
    const localX = cursorDip.x - mask.rectDip.x
    const localY = cursorDip.y - mask.rectDip.y
    if (localX < 0 || localY < 0 || localX >= mask.rectDip.width || localY >= mask.rectDip.height) return null
    const cellX = Math.min(mask.size - 1, Math.floor((localX / mask.rectDip.width) * mask.size))
    const cellY = Math.min(mask.size - 1, Math.floor((localY / mask.rectDip.height) * mask.size))
    return { x: cellX, y: cellY }
  }
}

export function sampleMask(mask: AlphaMaskUpload, cursorDip: Readonly<{ x: number; y: number }>, flipped = false): number {
  const localX = cursorDip.x - mask.rectDip.x
  const localY = cursorDip.y - mask.rectDip.y
  if (localX < 0 || localY < 0 || localX >= mask.rectDip.width || localY >= mask.rectDip.height) return 0
  const cellX = Math.min(mask.size - 1, Math.floor((localX / mask.rectDip.width) * mask.size))
  const cellY = Math.min(mask.size - 1, Math.floor((localY / mask.rectDip.height) * mask.size))
  return cellAt(mask, cellX, cellY, flipped)
}

function cellAt(mask: AlphaMaskUpload, x: number, y: number, flipped = false): number {
  if (x < 0 || y < 0 || x >= mask.size || y >= mask.size) return 0
  const col = flipped ? mask.size - 1 - x : x
  return mask.data[y * mask.size + col] ?? 0
}

/** 光标到窗口矩形的距离：矩形内为 0，矩形外取欧氏距离（DIP）。 */
export function distanceToRect(
  point: Readonly<{ x: number; y: number }>,
  rect: RectDip,
): number {
  const dx = point.x < 0 ? -point.x : point.x > rect.width ? point.x - rect.width : 0
  const dy = point.y < 0 ? -point.y : point.y > rect.height ? point.y - rect.height : 0
  if (dx === 0 && dy === 0) return 0
  return Math.sqrt(dx * dx + dy * dy)
}

/** 构造测试用 Mask：在 rect 内以中心为圆心的圆盘为实体。 */
export function circleMask(size: number, rectDip: RectDip, radiusRatio = 0.4): AlphaMaskUpload {
  const data = new Uint8Array(size * size)
  const center = (size - 1) / 2
  const radius = center * radiusRatio
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x - center
      const dy = y - center
      data[y * size + x] = Math.sqrt(dx * dx + dy * dy) <= radius ? 255 : 0
    }
  }
  return { generation: 1, size, data, rectDip }
}
