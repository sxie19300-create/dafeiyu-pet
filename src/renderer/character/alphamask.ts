// 加载时预生成的 64×64 Alpha Mask（SPECIFICATION 3.3 / 5.2）。
//
// 只有这里允许调用 canvas.getImageData()，且仅在 mount 期间一次；mousemove 回调里
// 只做纯内存查表，禁止 GPU→CPU 回读。
//
// 迟滞阈值（写死在本文件常量，便于主代理复核）：
// - MASK_CELL_SOLID_ALPHA = 160：单元覆盖率 ≥ 160/255（≈63%）才算“实心”。
//   取偏保守值，避免把抗锯齿边缘当成实体（与 docs/phase-0/plan.md Q2 建议的进入阈值 160 对齐）。
// - MASK_EXIT_DILATION_CELLS = 2：已命中后，只有周围 2 个格点（约 4 素材 DIP）内
//   都不存在实心格点，才判定“移出”。进入用 0 容差、退出用 2 格容差，避免边缘反复切换。

import { ART_SIZE, SILHOUETTE_PATHS } from './rig.js'

/** 建议尺寸 64×64（SPEC 3.3）。 */
export const MASK_SIZE = 64
/** 4×4 超采样再求平均覆盖率，减小路径抗锯齿造成的格点抖动。 */
export const MASK_SUPERSAMPLE = 4
/** 单元覆盖率阈值（0..255）。 */
export const MASK_CELL_SOLID_ALPHA = 160
/** 退出命中的容差（格点）。 */
export const MASK_EXIT_DILATION_CELLS = 2

export type AlphaMask = Readonly<{
  width: number
  height: number
  /** 长度 width*height，1=实心、0=透明；仅 Renderer 自己的 hitTest 用（阈值 160 后）。 */
  data: Uint8Array
  /** 原始覆盖率 0–255（未二值化）；上传给 Main 做穿透判定，Main 用 128/96 迟滞。 */
  coverage: Uint8Array
}>

/** 把实心轮廓离屏栅格化成 64×64 覆盖位图；纯内存、同步、不落盘。 */
export function buildAlphaMask(paths: readonly string[] = SILHOUETTE_PATHS): AlphaMask {
  const hi = MASK_SIZE * MASK_SUPERSAMPLE
  const canvas = document.createElement('canvas')
  canvas.width = hi
  canvas.height = hi
  const context = canvas.getContext('2d')
  if (!context) throw Error('alpha-mask:2d-context-unavailable')
  try {
    context.clearRect(0, 0, hi, hi)
    context.fillStyle = '#ffffff'
    // 一次性把 128 素材坐标缩放到超采样画布，路径本身不用改。
    const scale = hi / ART_SIZE
    context.setTransform(scale, 0, 0, scale, 0, 0)
    for (const path of paths) context.fill(new Path2D(path))

    const pixels = context.getImageData(0, 0, hi, hi).data
    const data = new Uint8Array(MASK_SIZE * MASK_SIZE)
    const coverage = new Uint8Array(MASK_SIZE * MASK_SIZE)
    const blockArea = MASK_SUPERSAMPLE * MASK_SUPERSAMPLE
    for (let cy = 0; cy < MASK_SIZE; cy += 1) {
      for (let cx = 0; cx < MASK_SIZE; cx += 1) {
        let sum = 0
        for (let sy = 0; sy < MASK_SUPERSAMPLE; sy += 1) {
          for (let sx = 0; sx < MASK_SUPERSAMPLE; sx += 1) {
            const px = cx * MASK_SUPERSAMPLE + sx
            const py = cy * MASK_SUPERSAMPLE + sy
            sum += pixels[(py * hi + px) * 4 + 3]
          }
        }
        const value = Math.round(sum / blockArea)
        const index = cy * MASK_SIZE + cx
        coverage[index] = value
        // 二值化只用于本进程的“实心”判定；上传给 Main 的是上面的原始覆盖率。
        data[index] = value >= MASK_CELL_SOLID_ALPHA ? 1 : 0
      }
    }
    return { width: MASK_SIZE, height: MASK_SIZE, data, coverage }
  } finally {
    // 尽早释放画布后备存储；位图已复制到 Uint8Array。
    canvas.width = 0
    canvas.height = 0
  }
}

type Cell = Readonly<{ cx: number; cy: number }>

/** 素材坐标（0..128 DIP）→ 格点索引；越界返回 null。 */
export function artToCell(artX: number, artY: number): Cell | null {
  if (!Number.isFinite(artX) || !Number.isFinite(artY)) return null
  const scale = MASK_SIZE / ART_SIZE
  const cx = Math.floor(artX * scale)
  const cy = Math.floor(artY * scale)
  if (cx < 0 || cy < 0 || cx >= MASK_SIZE || cy >= MASK_SIZE) return null
  return { cx, cy }
}

export function cellSolid(mask: AlphaMask, cx: number, cy: number): boolean {
  if (cx < 0 || cy < 0 || cx >= mask.width || cy >= mask.height) return false
  return mask.data[cy * mask.width + cx] === 1
}

/** (cx,cy) 周围 radius 格内是否存在实心格点（用于退出迟滞）。 */
export function hasSolidNear(mask: AlphaMask, cx: number, cy: number, radius: number): boolean {
  for (let dy = -radius; dy <= radius; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      if (cellSolid(mask, cx + dx, cy + dy)) return true
    }
  }
  return false
}

/** 素材坐标的原始（无迟滞）实心判定，自测与调试用。 */
export function sampleSolidAt(mask: AlphaMask, artX: number, artY: number): boolean {
  const cell = artToCell(artX, artY)
  return cell !== null && cellSolid(mask, cell.cx, cell.cy)
}

/**
 * 命中迟滞状态机（SPEC 3.3 “增加命中状态迟滞”）。
 * 进入：格点实心即命中；退出：扩大 MASK_EXIT_DILATION_CELLS 格仍无实心才释放。
 * 越界（角色局部之外）立即释放，避免透明区长期拦截鼠标。
 */
export class HitHysteresis {
  private latched = false

  reset(): void {
    this.latched = false
  }

  get value(): boolean {
    return this.latched
  }

  query(mask: AlphaMask, artX: number, artY: number): boolean {
    const cell = artToCell(artX, artY)
    if (cell === null) {
      this.latched = false
      return false
    }
    if (cellSolid(mask, cell.cx, cell.cy)) {
      this.latched = true
      return true
    }
    if (!this.latched) return false
    this.latched = hasSolidNear(mask, cell.cx, cell.cy, MASK_EXIT_DILATION_CELLS)
    return this.latched
  }
}
