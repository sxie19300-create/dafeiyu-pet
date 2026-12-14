// 窗口布局与 DIP 换算（纯函数，可确定性单测）。
//
// 唯一换算入口：Main 的 WindowManager 之外的模块不得重复做 DIP/物理像素换算
// （SPECIFICATION 2.3 第 6 条）。A 为覆盖活动屏的透明窗，B 为紧凑窗 + 节流 setBounds。

import type { RectDip, Strategy, WindowLayout } from '../../../src/shared/contracts.js'
import { WINDOW_SHAPES } from '../../../src/shared/contracts.js'

export type DisplayInfo = Readonly<{
  id: string
  /** DIP，可为负坐标（保留合成用例；V1 实机为单屏）。 */
  boundsDip: RectDip
  workAreaDip: RectDip
  scaleFactor: number
  primary?: boolean
}>

export type LayoutOptions = Readonly<{
  multiDisplayMode?: 'single-only' | 'primary-anchor'
  preferredDisplayId?: string
}>

/** 角色在 B 策略下距离窗口边缘的最小留白。 */
const B_MARGIN_DIP = WINDOW_SHAPES.B.marginDip
const B_WIDTH_DIP = WINDOW_SHAPES.B.widthDip
const B_HEIGHT_DIP = WINDOW_SHAPES.B.heightDip
/** 角色半径预算（DIP），用于让 A 策略的内部活动区避开边缘。 */
const CHARACTER_RADIUS_DIP = 64

export function primaryDisplay(
  displays: readonly DisplayInfo[],
  options?: LayoutOptions,
): DisplayInfo | null {
  if (options?.multiDisplayMode === 'primary-anchor') {
    if (displays.length === 0) return null
    if (options.preferredDisplayId) {
      const matched = displays.find(d => d.id === options.preferredDisplayId)
      if (matched) return matched
    }
    return displays.find(d => d.primary) ?? displays[0] ?? null
  }
  if (displays.length !== 1) return null
  return displays[0] ?? null
}

/** 依据当前显示器与实际缩放计算布局；默认单屏之外返回 null，primary-anchor 模式锚定主屏。 */
export function computeLayout(
  displays: readonly DisplayInfo[],
  strategy: Strategy,
  generation: number,
  options?: LayoutOptions,
): WindowLayout | null {
  const display = primaryDisplay(displays, options)
  if (display === null) return null
  if (!Number.isFinite(display.scaleFactor) || display.scaleFactor <= 0) return null
  const bounds = display.boundsDip
  const work = display.workAreaDip
  if (bounds.width <= 0 || bounds.height <= 0 || work.width <= 0 || work.height <= 0) return null

  const stage = insetRect(work, CHARACTER_RADIUS_DIP)
  if (stage.width <= 0 || stage.height <= 0) return null

  if (strategy === 'A') {
    return {
      generation,
      strategy,
      displayId: display.id,
      scaleFactor: display.scaleFactor,
      screenPx: toPhysical(bounds, display.scaleFactor),
      workPx: toPhysical(work, display.scaleFactor),
      windowDip: bounds,
      stageDip: stage,
      chaseDip: bounds,
    }
  }

  const initialCenter = centerOf(stage)
  const windowDip = windowRectFor(initialCenter, work)
  return {
    generation,
    strategy,
    displayId: display.id,
    scaleFactor: display.scaleFactor,
    screenPx: toPhysical(bounds, display.scaleFactor),
    workPx: toPhysical(work, display.scaleFactor),
    windowDip,
    stageDip: stage,
    chaseDip: windowDip,
  }
}

/** B 策略：以角色中心求窗口 DIP 矩形，并夹在工作区内。 */
export function windowRectFor(center: Readonly<{ x: number; y: number }>, workAreaDip: RectDip): RectDip {
  const desired = {
    x: center.x - B_WIDTH_DIP / 2,
    y: center.y - B_HEIGHT_DIP / 2,
    width: B_WIDTH_DIP,
    height: B_HEIGHT_DIP,
  }
  return clampToRect(desired, workAreaDip)
}

/** B 策略：把角色中心换算成窗口局部 DIP（左上角为原点）。 */
export function toWindowLocal(
  center: Readonly<{ x: number; y: number }>,
  windowDip: RectDip,
): { x: number; y: number } {
  return { x: center.x - windowDip.x, y: center.y - windowDip.y }
}

/** A 策略：角色中心即窗口局部坐标（窗口覆盖整屏，原点对齐布局原点）。 */
export function toCoverLocal(
  center: Readonly<{ x: number; y: number }>,
  windowDip: RectDip,
): { x: number; y: number } {
  return { x: center.x - windowDip.x, y: center.y - windowDip.y }
}

export function clampToRect(rect: RectDip, bounds: RectDip): RectDip {
  const width = Math.min(rect.width, bounds.width)
  const height = Math.min(rect.height, bounds.height)
  const x = clamp(rect.x, bounds.x, bounds.x + bounds.width - width)
  const y = clamp(rect.y, bounds.y, bounds.y + bounds.height - height)
  return { x: round(x), y: round(y), width, height }
}

export function toPhysical(rect: RectDip, scaleFactor: number): RectDip {
  return {
    x: Math.round(rect.x * scaleFactor),
    y: Math.round(rect.y * scaleFactor),
    width: Math.round(rect.width * scaleFactor),
    height: Math.round(rect.height * scaleFactor),
  }
}

export function toDip(rect: RectDip, scaleFactor: number): RectDip {
  if (scaleFactor <= 0) throw Error('scale-factor')
  return {
    x: rect.x / scaleFactor,
    y: rect.y / scaleFactor,
    width: rect.width / scaleFactor,
    height: rect.height / scaleFactor,
  }
}

export function insetRect(rect: RectDip, by: number): RectDip {
  return {
    x: rect.x + by,
    y: rect.y + by,
    width: rect.width - by * 2,
    height: rect.height - by * 2,
  }
}

export function centerOf(rect: RectDip): { x: number; y: number } {
  return { x: round(rect.x + rect.width / 2), y: round(rect.y + rect.height / 2) }
}

export function rectEquals(a: RectDip, b: RectDip): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** 稳定布局指纹：只用于判断拓扑/缩放是否变化。 */
export function layoutSignature(displays: readonly DisplayInfo[]): string {
  const parts = displays.map(display => [
    display.id,
    display.boundsDip.x,
    display.boundsDip.y,
    display.boundsDip.width,
    display.boundsDip.height,
    display.workAreaDip.x,
    display.workAreaDip.y,
    display.workAreaDip.width,
    display.workAreaDip.height,
    display.scaleFactor,
  ].join(','))
  parts.sort()
  return parts.join('/')
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return value < min ? min : value > max ? max : value
}

function round(value: number): number {
  return Math.round(value)
}

export { B_MARGIN_DIP, B_HEIGHT_DIP, B_WIDTH_DIP, CHARACTER_RADIUS_DIP }
